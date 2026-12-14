import crypto from 'node:crypto';
import type { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { OAuth2Client } from 'google-auth-library';
import { pool } from '../config/db.ts';
import type {
  AuthProvider,
  SafeCustomer,
  AdminCustomer,
  CustomerRecord,
  AuthSession,
  RegisterCustomerInput,
  RequestRegistrationOtpInput,
  LoginCustomerInput,
  UpdateCustomerProfileInput,
  AuthResponseData,
  VerifiedGoogleProfile,
} from '../types/customer.types.ts';
import * as otpService from './otp.service.ts';

interface CustomerRow extends RowDataPacket {
  id: string;
  full_name: string;
  email: string;
  password_hash: string | null;
  google_sub?: string | null;
  auth_provider?: AuthProvider | null;
  email_verified?: number | boolean | null;
  mobile_number: string | null;
  gender: string | null;
  address: string | null;
  created_at: Date | string;
  updated_at?: Date | string;
}

const BASE_CUSTOMER_SELECT_COLUMNS =
  'id, full_name, email, password_hash, mobile_number, gender, address, created_at';

const GOOGLE_CUSTOMER_SELECT_COLUMNS =
  'id, full_name, email, password_hash, google_sub, auth_provider, email_verified, mobile_number, gender, address, created_at';

function mapRowToSafeCustomer(row: CustomerRow): SafeCustomer {
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    authProvider: row.auth_provider ?? undefined,
    emailVerified:
      row.email_verified !== undefined && row.email_verified !== null
        ? Boolean(row.email_verified)
        : undefined,
    mobileNumber: row.mobile_number ?? undefined,
    gender: row.gender ?? undefined,
    address: row.address ?? undefined,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

function mapRowToCustomerRecord(row: CustomerRow): CustomerRecord {
  return {
    ...mapRowToSafeCustomer(row),
    passwordHash: row.password_hash ?? null,
    googleSub: row.google_sub ?? undefined,
  };
}

interface AdminCustomerRow extends RowDataPacket {
  id: string;
  full_name: string;
  email: string;
  mobile_number: string | null;
  gender: string | null;
  address: string | null;
  created_at: Date | string;
  total_orders: number | string;
  total_spent: number | string;
}

function mapRowToAdminCustomer(row: AdminCustomerRow): AdminCustomer {
  return {
    id: row.id,
    fullName: row.full_name,
    email: row.email,
    mobileNumber: row.mobile_number ?? undefined,
    gender: row.gender ?? undefined,
    address: row.address ?? undefined,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    totalOrders: Number(row.total_orders) || 0,
    totalSpent: Number(Number(row.total_spent || 0).toFixed(2)),
  };
}

// In-memory cache synced with MySQL to support synchronous downstream middleware/controllers
const customersByEmail: Map<string, CustomerRecord> = new Map();
const customersById: Map<string, CustomerRecord> = new Map();
const customersByGoogleSub: Map<string, CustomerRecord> = new Map();
const activeSessions: Map<string, { session: AuthSession; customer: SafeCustomer }> = new Map();

function syncCustomerCache(record: CustomerRecord, previousEmail?: string): void {
  if (previousEmail && previousEmail.toLowerCase() !== record.email.toLowerCase()) {
    customersByEmail.delete(previousEmail.toLowerCase());
  }
  customersById.set(record.id, record);
  customersByEmail.set(record.email.toLowerCase(), record);
  if (record.googleSub) {
    customersByGoogleSub.set(record.googleSub, record);
  }
}

// Secure password hashing using Node.js native crypto scrypt with unique salt
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64);
  return `${salt}:${derivedKey.toString('hex')}`;
}

// Timing-safe password verification (null-safe for Google-only accounts)
export function verifyPassword(password: string, storedHash?: string | null): boolean {
  if (!storedHash || typeof storedHash !== 'string') {
    return false;
  }
  try {
    const parts = storedHash.split(':');
    const salt = parts[0];
    const key = parts[1];
    if (!salt || !key) {
      return false;
    }
    const keyBuffer = Buffer.from(key, 'hex');
    const derivedKey = crypto.scryptSync(password, salt, 64);
    if (keyBuffer.length !== derivedKey.length) {
      return false;
    }
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
  } catch {
    return false;
  }
}

// Generate cryptographically secure random authentication token
export function generateAuthToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

// Strip sensitive auth fields from customer object before returning
export function toSafeCustomer(record: CustomerRecord): SafeCustomer {
  return {
    id: record.id,
    fullName: record.fullName,
    email: record.email,
    authProvider: record.authProvider,
    emailVerified: record.emailVerified,
    mobileNumber: record.mobileNumber,
    gender: record.gender,
    address: record.address,
    createdAt: record.createdAt,
  };
}

let isSeeded = false;

/**
 * Loads customers and active sessions from MySQL without seeding demo records.
 * Synchronizes active sessions and customer maps from the database.
 */
export async function ensureCustomersSeeded(): Promise<void> {
  if (isSeeded) return;

  try {
    // Refresh customers from MySQL using schema-compatible base columns
    const [allCustomers] = await pool.query<CustomerRow[]>(`SELECT ${BASE_CUSTOMER_SELECT_COLUMNS} FROM customers`);
    customersById.clear();
    customersByEmail.clear();
    customersByGoogleSub.clear();
    for (const r of allCustomers) {
      const rec = mapRowToCustomerRecord(r);
      syncCustomerCache(rec);
    }

    // Refresh active sessions from MySQL (only unexpired)
    const [allSessions] = await pool.query<RowDataPacket[]>(
      `SELECT s.token, s.customer_id, s.created_at, s.expires_at,
              c.id as cust_id, c.full_name, c.email, c.password_hash,
              c.mobile_number, c.gender, c.address, c.created_at as cust_created_at
       FROM customer_sessions s
       JOIN customers c ON s.customer_id = c.id
       WHERE s.expires_at > NOW()`
    );

    activeSessions.clear();
    for (const s of allSessions) {
      const custRow: CustomerRow = {
        id: String(s['cust_id']),
        full_name: String(s['full_name']),
        email: String(s['email']),
        password_hash: s['password_hash'] !== null && s['password_hash'] !== undefined ? String(s['password_hash']) : null,
        mobile_number: s['mobile_number'] ? String(s['mobile_number']) : null,
        gender: s['gender'] ? String(s['gender']) : null,
        address: s['address'] ? String(s['address']) : null,
        created_at: s['cust_created_at'] instanceof Date ? s['cust_created_at'] : String(s['cust_created_at']),
      } as CustomerRow;

      const safeCust = mapRowToSafeCustomer(custRow);
      const sessionObj: AuthSession = {
        token: String(s['token']),
        customerId: String(s['customer_id']),
        createdAt: s['created_at'] instanceof Date ? s['created_at'].toISOString() : String(s['created_at']),
        expiresAt: s['expires_at'] instanceof Date ? s['expires_at'].toISOString() : String(s['expires_at']),
      };
      activeSessions.set(sessionObj.token, { session: sessionObj, customer: safeCust });
    }

    isSeeded = true;
  } catch (error) {
    console.warn('[CustomerService] Could not check/seed customers in MySQL:', error instanceof Error ? error.message : error);
  }
}

export function findCustomerByEmail(email: string): Promise<CustomerRecord | undefined> & (CustomerRecord | undefined) {
  const normalized = email.trim().toLowerCase();
  const cached = customersByEmail.get(normalized);

  const promise = (async () => {
    await ensureCustomersSeeded();
    const [rows] = await pool.query<CustomerRow[]>(
      `SELECT ${BASE_CUSTOMER_SELECT_COLUMNS} FROM customers WHERE LOWER(email) = LOWER(?) LIMIT 1`,
      [normalized]
    );
    const row = rows[0];
    if (!row) {
      customersByEmail.delete(normalized);
      return undefined;
    }
    const rec = mapRowToCustomerRecord(row);
    syncCustomerCache(rec);
    return rec;
  })();

  if (cached) {
    return Object.assign(promise, cached) as any;
  }
  return promise as any;
}

export function findCustomerById(id: string): Promise<SafeCustomer | undefined> & (SafeCustomer | undefined) {
  const trimmed = id.trim();
  const cached = customersById.get(trimmed);

  const promise = (async () => {
    await ensureCustomersSeeded();
    const [rows] = await pool.query<CustomerRow[]>(
      `SELECT ${BASE_CUSTOMER_SELECT_COLUMNS} FROM customers WHERE id = ? LIMIT 1`,
      [trimmed]
    );
    const row = rows[0];
    if (!row) {
      customersById.delete(trimmed);
      return undefined;
    }
    const rec = mapRowToCustomerRecord(row);
    syncCustomerCache(rec);
    return toSafeCustomer(rec);
  })();

  if (cached) {
    return Object.assign(promise, toSafeCustomer(cached)) as any;
  }
  return promise as any;
}

export function registerCustomer(input: RegisterCustomerInput): Promise<SafeCustomer> & SafeCustomer {
  const normalizedEmail = input.email.trim().toLowerCase();
  const id = `cust-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const passwordHash = hashPassword(input.password);
  const createdAt = new Date().toISOString();

  const tempRecord: CustomerRecord = {
    id,
    fullName: input.fullName.trim(),
    email: normalizedEmail,
    mobileNumber: input.mobileNumber?.trim() || undefined,
    gender: input.gender?.trim() || undefined,
    address: input.address?.trim() || undefined,
    passwordHash,
    createdAt,
  };
  const safeTemp = toSafeCustomer(tempRecord);

  // Optimistically set in memory
  syncCustomerCache(tempRecord);

  const promise = (async () => {
    await ensureCustomersSeeded();

    const [existing] = await pool.query<RowDataPacket[]>(
      'SELECT id FROM customers WHERE LOWER(email) = LOWER(?) LIMIT 1',
      [normalizedEmail]
    );

    if (existing.length > 0) {
      customersByEmail.delete(normalizedEmail);
      customersById.delete(id);
      throw new Error(`EMAIL_ALREADY_EXISTS: An account with email '${normalizedEmail}' already exists`);
    }

    await pool.query<ResultSetHeader>(
      `INSERT INTO customers (id, full_name, email, password_hash, mobile_number, gender, address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        tempRecord.id,
        tempRecord.fullName,
        tempRecord.email,
        tempRecord.passwordHash,
        tempRecord.mobileNumber ?? null,
        tempRecord.gender ?? null,
        tempRecord.address ?? null,
        new Date(),
      ]
    );

    syncCustomerCache(tempRecord);

    return safeTemp;
  })();

  return Object.assign(promise, safeTemp) as any;
}

async function persistCustomerSession(
  customer: SafeCustomer,
  tokenOverride?: string
): Promise<AuthResponseData> {
  const token = tokenOverride || generateAuthToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);

  const session: AuthSession = {
    token,
    customerId: customer.id,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };

  await pool.query<ResultSetHeader>(
    `INSERT INTO customer_sessions (token, customer_id, created_at, expires_at)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE expires_at = VALUES(expires_at)`,
    [token, customer.id, now, expiresAt]
  );

  activeSessions.set(token, { session, customer });

  return {
    token,
    customer,
  };
}

export function loginCustomer(input: LoginCustomerInput): Promise<AuthResponseData> & AuthResponseData {
  const normalizedEmail = input.email.trim().toLowerCase();
  const cachedRecord = customersByEmail.get(normalizedEmail);

  let syncAuthData: AuthResponseData | null = null;
  if (cachedRecord && verifyPassword(input.password, cachedRecord.passwordHash)) {
    const token = generateAuthToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const safeCust = toSafeCustomer(cachedRecord);
    const session: AuthSession = {
      token,
      customerId: cachedRecord.id,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };
    activeSessions.set(token, { session, customer: safeCust });
    syncAuthData = { token, customer: safeCust };
  }

  const promise = (async () => {
    await ensureCustomersSeeded();

    const [rows] = await pool.query<CustomerRow[]>(
      `SELECT ${BASE_CUSTOMER_SELECT_COLUMNS} FROM customers WHERE LOWER(email) = LOWER(?) LIMIT 1`,
      [normalizedEmail]
    );
    const record = rows[0];

    if (!record || !verifyPassword(input.password, record.password_hash)) {
      throw new Error('INVALID_CREDENTIALS: Invalid email or password');
    }

    const mappedRecord = mapRowToCustomerRecord(record);
    syncCustomerCache(mappedRecord);

    return persistCustomerSession(toSafeCustomer(mappedRecord), syncAuthData?.token);
  })();

  if (syncAuthData) {
    return Object.assign(promise, syncAuthData) as any;
  }
  return promise as any;
}

const ALLOWED_GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const GOOGLE_TOKEN_VERIFY_TIMEOUT_MS = 10_000;
let googleOAuthClient: OAuth2Client | null = null;
let cachedGoogleClientId: string | null = null;

function getGoogleOAuthClient(): { client: OAuth2Client; clientId: string } {
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  if (!clientId) {
    throw new Error('GOOGLE_AUTH_NOT_CONFIGURED: GOOGLE_CLIENT_ID is not configured on the server');
  }
  if (!googleOAuthClient || cachedGoogleClientId !== clientId) {
    googleOAuthClient = new OAuth2Client({
      clientId,
      transporterOptions: {
        timeout: GOOGLE_TOKEN_VERIFY_TIMEOUT_MS,
        retry: false,
      },
    });
    cachedGoogleClientId = clientId;
  }
  return { client: googleOAuthClient, clientId };
}

export async function verifyGoogleIdToken(idToken: string): Promise<VerifiedGoogleProfile> {
  const trimmedToken = idToken.trim();
  if (!trimmedToken) {
    throw new Error('INVALID_GOOGLE_TOKEN: Google ID token is required');
  }

  const { client, clientId } = getGoogleOAuthClient();

  const verificationStartedAt = Date.now();
  console.info('[GoogleAuth] token verification started');
  let ticket;
  try {
    ticket = await client.verifyIdToken({
      idToken: trimmedToken,
      audience: clientId,
    });
  } catch {
    throw new Error('INVALID_GOOGLE_TOKEN: Google ID token verification failed');
  } finally {
    console.info(
      `[GoogleAuth] token verification completed in ${Date.now() - verificationStartedAt}ms`
    );
  }

  const payload = ticket.getPayload();
  if (!payload) {
    throw new Error('INVALID_GOOGLE_TOKEN: Google ID token payload is missing');
  }

  if (!payload.iss || !ALLOWED_GOOGLE_ISSUERS.has(payload.iss)) {
    throw new Error('INVALID_GOOGLE_TOKEN: Invalid Google token issuer');
  }

  if (payload.aud !== clientId) {
    throw new Error('INVALID_GOOGLE_TOKEN: Invalid Google token audience');
  }

  if (!payload.exp || payload.exp * 1000 <= Date.now()) {
    throw new Error('INVALID_GOOGLE_TOKEN: Google ID token has expired');
  }

  const sub = payload.sub?.trim();
  if (!sub) {
    throw new Error('INVALID_GOOGLE_TOKEN: Google subject identifier (sub) is missing');
  }

  const email = payload.email?.trim().toLowerCase();
  if (!email) {
    throw new Error('INVALID_GOOGLE_TOKEN: Google account email is missing');
  }

  if (payload.email_verified !== true) {
    throw new Error('GOOGLE_EMAIL_NOT_VERIFIED: Google account email address must be verified');
  }

  const fallbackName = email.split('@')[0] || 'Kanchan Customer';
  const name = (payload.name?.trim() || fallbackName).slice(0, 150);

  return {
    sub,
    email,
    emailVerified: true,
    name,
  };
}

export async function loginWithGoogle(idToken: string): Promise<AuthResponseData> {
  const googleUser = await verifyGoogleIdToken(idToken);
  await ensureCustomersSeeded();

  let resolvedRecord: CustomerRecord | null = null;

  // Fast path: lock-free lookup when an already-verified Google account signs in again
  const lookupStartedAt = Date.now();
  try {
    const [fastRows] = await pool.query<CustomerRow[]>(
      `SELECT ${GOOGLE_CUSTOMER_SELECT_COLUMNS}
       FROM customers
       WHERE google_sub = ?
       LIMIT 1`,
      [googleUser.sub]
    );

    const existingGoogleCustomer = fastRows[0];
    if (existingGoogleCustomer && Boolean(existingGoogleCustomer.email_verified)) {
      resolvedRecord = mapRowToCustomerRecord(existingGoogleCustomer);
    }
    console.info(
      `[GoogleAuth] customer lookup completed in ${Date.now() - lookupStartedAt}ms`
    );
  } catch (error: unknown) {
    const err = error as { code?: string; errno?: number };
    if (err?.code === 'ER_BAD_FIELD_ERROR' || err?.errno === 1054) {
      throw new Error(
        'GOOGLE_AUTH_MIGRATION_REQUIRED: Database schema is missing Google OAuth columns'
      );
    }
    throw error;
  }

  if (!resolvedRecord) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const connectionStartedAt = Date.now();
      const connection = await pool.getConnection();
      console.info(
        `[GoogleAuth] database connection acquired in ${Date.now() - connectionStartedAt}ms`
      );
      const transactionStartedAt = Date.now();
      let committed = false;

      try {
        await connection.beginTransaction();

        // 1. Always look up by google_sub first so linked accounts survive email edits
        const [subRows] = await connection.query<CustomerRow[]>(
          `SELECT ${GOOGLE_CUSTOMER_SELECT_COLUMNS}
           FROM customers
           WHERE google_sub = ?
           LIMIT 1
           FOR UPDATE`,
          [googleUser.sub]
        );

        const matchedBySub = subRows[0];
        if (matchedBySub) {
          if (!matchedBySub.email_verified) {
            await connection.query<ResultSetHeader>(
              'UPDATE customers SET email_verified = 1 WHERE id = ?',
              [matchedBySub.id]
            );
          }

          await connection.commit();
          committed = true;
          console.info(
            `[GoogleAuth] transaction completed in ${Date.now() - transactionStartedAt}ms`
          );

          resolvedRecord = mapRowToCustomerRecord({
            ...matchedBySub,
            email_verified: 1,
          });
          break;
        }

        // 2. Otherwise check for an existing account matching the verified email
        const [emailRows] = await connection.query<CustomerRow[]>(
          `SELECT ${GOOGLE_CUSTOMER_SELECT_COLUMNS}
           FROM customers
           WHERE LOWER(email) = LOWER(?)
           LIMIT 1
           FOR UPDATE`,
          [googleUser.email]
        );

        const matchedByEmail = emailRows[0];
        if (matchedByEmail) {
          if (matchedByEmail.google_sub && matchedByEmail.google_sub !== googleUser.sub) {
            throw new Error(
              'GOOGLE_ACCOUNT_CONFLICT: This email address is already linked to a different Google account'
            );
          }

          const nextProvider: AuthProvider = matchedByEmail.password_hash ? 'both' : 'google';
          await connection.query<ResultSetHeader>(
            `UPDATE customers
             SET google_sub = ?, auth_provider = ?, email_verified = 1
             WHERE id = ?`,
            [googleUser.sub, nextProvider, matchedByEmail.id]
          );

          await connection.commit();
          committed = true;
          console.info(
            `[GoogleAuth] transaction completed in ${Date.now() - transactionStartedAt}ms`
          );

          resolvedRecord = mapRowToCustomerRecord({
            ...matchedByEmail,
            google_sub: googleUser.sub,
            auth_provider: nextProvider,
            email_verified: 1,
          });
          break;
        }

        // 3. No existing customer — create a passwordless Google-only customer
        const newId = `cust-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        const createdAtDate = new Date();

        await connection.query<ResultSetHeader>(
          `INSERT INTO customers (id, full_name, email, password_hash, google_sub, auth_provider, email_verified, created_at)
           VALUES (?, ?, ?, NULL, ?, 'google', 1, ?)`,
          [newId, googleUser.name, googleUser.email, googleUser.sub, createdAtDate]
        );

        await connection.commit();
        committed = true;
        console.info(
          `[GoogleAuth] transaction completed in ${Date.now() - transactionStartedAt}ms`
        );

        resolvedRecord = {
          id: newId,
          fullName: googleUser.name,
          email: googleUser.email,
          authProvider: 'google',
          emailVerified: true,
          passwordHash: null,
          googleSub: googleUser.sub,
          createdAt: createdAtDate.toISOString(),
        };
        break;
      } catch (error: unknown) {
        if (!committed) {
          await connection.rollback().catch(() => {});
        }

        const err = error as { code?: string; errno?: number };
        if (err?.code === 'ER_BAD_FIELD_ERROR' || err?.errno === 1054) {
          throw new Error(
            'GOOGLE_AUTH_MIGRATION_REQUIRED: Database schema is missing Google OAuth columns'
          );
        }
        const isDuplicateKey = err?.code === 'ER_DUP_ENTRY' || err?.errno === 1062;
        if (isDuplicateKey && attempt === 0) {
          // Concurrent request inserted the row between our SELECT and INSERT; retry once
          continue;
        }
        throw error;
      } finally {
        connection.release();
      }
    }
  }

  if (!resolvedRecord) {
    throw new Error('GOOGLE_AUTH_FAILED: Unable to resolve customer account');
  }

  syncCustomerCache(resolvedRecord);
  const safeCustomer = toSafeCustomer(resolvedRecord);

  // Sync any pre-existing cached sessions for this customer ID
  for (const [t, sess] of activeSessions.entries()) {
    if (sess.customer.id === safeCustomer.id) {
      sess.customer = safeCustomer;
      activeSessions.set(t, sess);
    }
  }

  const sessionStartedAt = Date.now();
  const authData = await persistCustomerSession(safeCustomer);
  console.info(
    `[GoogleAuth] session creation completed in ${Date.now() - sessionStartedAt}ms`
  );
  return authData;
}

export function verifySessionToken(token: string): (Promise<SafeCustomer | undefined> & SafeCustomer) | undefined {
  const trimmed = token.trim();
  const cached = activeSessions.get(trimmed);

  if (cached) {
    if (new Date(cached.session.expiresAt) < new Date()) {
      activeSessions.delete(trimmed);
      pool.query('DELETE FROM customer_sessions WHERE token = ?', [trimmed]).catch(() => {});
      return undefined;
    }
  }

  const promise = (async () => {
    await ensureCustomersSeeded();

    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT s.token, s.customer_id, s.expires_at,
              c.id, c.full_name, c.email, c.password_hash,
              c.mobile_number, c.gender, c.address, c.created_at
       FROM customer_sessions s
       JOIN customers c ON s.customer_id = c.id
       WHERE s.token = ?
       LIMIT 1`,
      [trimmed]
    );

    const row = rows[0];
    if (!row) {
      activeSessions.delete(trimmed);
      return undefined;
    }

    const expiresAt = row['expires_at'] instanceof Date ? row['expires_at'] : new Date(row['expires_at']);
    if (expiresAt < new Date()) {
      await pool.query('DELETE FROM customer_sessions WHERE token = ?', [trimmed]);
      activeSessions.delete(trimmed);
      return undefined;
    }

    const safeCustomer = mapRowToSafeCustomer(row as CustomerRow);
    const sessionObj: AuthSession = {
      token: String(row['token']),
      customerId: String(row['customer_id']),
      createdAt: row['created_at'] instanceof Date ? row['created_at'].toISOString() : String(row['created_at']),
      expiresAt: expiresAt.toISOString(),
    };

    activeSessions.set(trimmed, { session: sessionObj, customer: safeCustomer });
    return safeCustomer;
  })();

  if (cached) {
    return Object.assign(promise, cached.customer) as any;
  }
  return promise as any;
}

export function logoutCustomer(token: string): Promise<boolean> & boolean {
  const trimmed = token.trim();
  const existed = activeSessions.delete(trimmed);

  const promise = (async () => {
    await ensureCustomersSeeded();
    const [result] = await pool.query<ResultSetHeader>(
      'DELETE FROM customer_sessions WHERE token = ?',
      [trimmed]
    );
    activeSessions.delete(trimmed);
    return (result.affectedRows ?? 0) > 0 || existed;
  })();

  return Object.assign(promise, existed) as any;
}

export function updateCustomerProfile(
  customerId: string,
  input: UpdateCustomerProfileInput
): Promise<SafeCustomer> & SafeCustomer {
  const cached = customersById.get(customerId.trim());

  let tempUpdated: SafeCustomer | null = null;
  if (cached) {
    tempUpdated = {
      ...toSafeCustomer(cached),
      fullName: input.fullName !== undefined ? input.fullName.trim() : cached.fullName,
      email: input.email !== undefined ? input.email.trim().toLowerCase() : cached.email,
      mobileNumber: input.mobileNumber !== undefined ? input.mobileNumber.trim() || undefined : cached.mobileNumber,
      gender: input.gender !== undefined ? input.gender.trim() || undefined : cached.gender,
      address: input.address !== undefined ? input.address.trim() || undefined : cached.address,
    };
  }

  const promise = (async () => {
    await ensureCustomersSeeded();

    const [rows] = await pool.query<CustomerRow[]>(
      `SELECT ${BASE_CUSTOMER_SELECT_COLUMNS} FROM customers WHERE id = ? LIMIT 1`,
      [customerId.trim()]
    );
    const existing = rows[0];
    if (!existing) {
      throw new Error(`CUSTOMER_NOT_FOUND: Customer with ID '${customerId}' does not exist`);
    }

    let updatedEmail = existing.email;
    if (input.email !== undefined) {
      const normalizedEmail = input.email.trim().toLowerCase();
      if (normalizedEmail !== existing.email.toLowerCase()) {
        const [duplicateRows] = await pool.query<RowDataPacket[]>(
          'SELECT id FROM customers WHERE LOWER(email) = LOWER(?) AND id != ? LIMIT 1',
          [normalizedEmail, customerId.trim()]
        );
        if (duplicateRows.length > 0) {
          throw new Error(`EMAIL_ALREADY_EXISTS: Email '${normalizedEmail}' is already registered to another account`);
        }
        updatedEmail = normalizedEmail;
      }
    }

    const updatedFullName = input.fullName !== undefined ? input.fullName.trim() : existing.full_name;
    const updatedMobile = input.mobileNumber !== undefined ? (input.mobileNumber.trim() || null) : existing.mobile_number;
    const updatedGender = input.gender !== undefined ? (input.gender.trim() || null) : existing.gender;
    const updatedAddress = input.address !== undefined ? (input.address.trim() || null) : existing.address;

    await pool.query<ResultSetHeader>(
      `UPDATE customers
       SET full_name = ?, email = ?, mobile_number = ?, gender = ?, address = ?
       WHERE id = ?`,
      [
        updatedFullName,
        updatedEmail,
        updatedMobile,
        updatedGender,
        updatedAddress,
        customerId.trim(),
      ]
    );

    const updatedRecord: CustomerRecord = {
      id: existing.id,
      fullName: updatedFullName,
      email: updatedEmail,
      mobileNumber: updatedMobile ?? undefined,
      gender: updatedGender ?? undefined,
      address: updatedAddress ?? undefined,
      passwordHash: existing.password_hash ?? null,
      createdAt: existing.created_at instanceof Date ? existing.created_at.toISOString() : String(existing.created_at),
    };

    syncCustomerCache(updatedRecord, existing.email);

    const safeResult = toSafeCustomer(updatedRecord);

    // Update active session instances for this customer
    for (const [t, sess] of activeSessions.entries()) {
      if (sess.customer.id === existing.id) {
        sess.customer = safeResult;
        activeSessions.set(t, sess);
      }
    }

    return safeResult;
  })();

  if (tempUpdated) {
    return Object.assign(promise, tempUpdated) as any;
  }
  return promise as any;
}

export function getAllCustomers(search?: string): Promise<AdminCustomer[]> & AdminCustomer[] {
  let cachedList: AdminCustomer[] = Array.from(customersById.values()).map((c) => ({
    ...toSafeCustomer(c),
    totalOrders: 0,
    totalSpent: 0,
  }));
  if (search && search.trim()) {
    const q = search.trim().toLowerCase();
    cachedList = cachedList.filter(
      (c) =>
        c.fullName.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q) ||
        (c.mobileNumber && c.mobileNumber.toLowerCase().includes(q))
    );
  }

  const promise = (async () => {
    await ensureCustomersSeeded();

    let query = `
      SELECT 
        c.id, 
        c.full_name, 
        c.email, 
        c.mobile_number, 
        c.gender, 
        c.address, 
        c.created_at,
        COUNT(o.id) AS total_orders,
        COALESCE(SUM(o.total_amount), 0.00) AS total_spent
      FROM customers c
      LEFT JOIN orders o ON c.id = o.customer_id
    `;
    const params: string[] = [];

    if (search && search.trim()) {
      query += ' WHERE LOWER(c.full_name) LIKE ? OR LOWER(c.email) LIKE ? OR LOWER(c.mobile_number) LIKE ?';
      const term = `%${search.trim().toLowerCase()}%`;
      params.push(term, term, term);
    }

    query += `
      GROUP BY 
        c.id, 
        c.full_name, 
        c.email, 
        c.mobile_number, 
        c.gender, 
        c.address, 
        c.created_at
      ORDER BY c.created_at DESC
    `;

    const [rows] = await pool.query<AdminCustomerRow[]>(query, params);
    return rows.map(mapRowToAdminCustomer);
  })();

  return Object.assign(promise, cachedList) as any;
}

const nonExistentForgotCooldowns: Map<string, number> = new Map();

export async function requestRegistrationOtp(
  input: RequestRegistrationOtpInput
): Promise<otpService.RequestEmailOtpResult & { email: string }> {
  await ensureCustomersSeeded();

  const normalizedEmail = input.email.trim().toLowerCase();
  const [existing] = await pool.query<RowDataPacket[]>(
    'SELECT id FROM customers WHERE LOWER(email) = LOWER(?) LIMIT 1',
    [normalizedEmail]
  );

  if (existing.length > 0) {
    throw new Error(
      `EMAIL_ALREADY_EXISTS: An account with email '${normalizedEmail}' already exists`
    );
  }

  const passwordHash = hashPassword(input.password);
  const otpResult = await otpService.requestEmailOtp({
    email: normalizedEmail,
    purpose: 'register',
    customerId: null,
    pendingPayload: {
      fullName: input.fullName.trim(),
      email: normalizedEmail,
      passwordHash,
      mobileNumber: input.mobileNumber?.trim() || undefined,
      gender: input.gender?.trim() || undefined,
      address: input.address?.trim() || undefined,
    },
    fullNameForEmail: input.fullName.trim(),
  });

  return {
    email: normalizedEmail,
    ...otpResult,
  };
}

export async function verifyRegistrationOtpAndCreateCustomer(params: {
  email: string;
  otp: string;
}): Promise<AuthResponseData> {
  await ensureCustomersSeeded();

  const normalizedEmail = params.email.trim().toLowerCase();

  const createdRecord = await otpService.verifyAndConsumeOtpInTransaction({
    email: normalizedEmail,
    purpose: 'register',
    otp: params.otp,
    onVerified: async (connection, otpRow) => {
      const pending = otpService.parsePendingRegistrationPayload(
        otpRow.pending_payload_json
      );
      if (!pending) {
        throw new Error(
          'REGISTRATION_PAYLOAD_MISSING: Pending registration details are unavailable. Please restart signup.'
        );
      }

      const [existing] = await connection.query<RowDataPacket[]>(
        'SELECT id FROM customers WHERE LOWER(email) = LOWER(?) LIMIT 1 FOR UPDATE',
        [normalizedEmail]
      );
      if (existing.length > 0) {
        throw new Error(
          `EMAIL_ALREADY_EXISTS: An account with email '${normalizedEmail}' already exists`
        );
      }

      const newId = `cust-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const createdAtDate = new Date();

      await connection.query<ResultSetHeader>(
        `INSERT INTO customers (
          id, full_name, email, password_hash, google_sub, auth_provider, email_verified,
          mobile_number, gender, address, created_at
        ) VALUES (?, ?, ?, ?, NULL, 'local', 1, ?, ?, ?, ?)`,
        [
          newId,
          pending.fullName,
          normalizedEmail,
          pending.passwordHash,
          pending.mobileNumber ?? null,
          pending.gender ?? null,
          pending.address ?? null,
          createdAtDate,
        ]
      );

      const record: CustomerRecord = {
        id: newId,
        fullName: pending.fullName,
        email: normalizedEmail,
        authProvider: 'local',
        emailVerified: true,
        mobileNumber: pending.mobileNumber,
        gender: pending.gender,
        address: pending.address,
        passwordHash: pending.passwordHash,
        createdAt: createdAtDate.toISOString(),
      };

      return record;
    },
  });

  syncCustomerCache(createdRecord);
  const safeCustomer = toSafeCustomer(createdRecord);
  return persistCustomerSession(safeCustomer);
}

export async function requestPasswordResetOtp(
  email: string
): Promise<{
  expiresInSeconds: number;
  resendCooldownSeconds: number;
  resendAvailableAt: string;
  expiresAt: string;
}> {
  await ensureCustomersSeeded();

  const normalizedEmail = email.trim().toLowerCase();

  const [rows] = await pool.query<CustomerRow[]>(
    `SELECT ${BASE_CUSTOMER_SELECT_COLUMNS}
     FROM customers
     WHERE LOWER(email) = LOWER(?)
     LIMIT 1`,
    [normalizedEmail]
  );

  const customer = rows[0];
  if (!customer) {
    // Validate config/migration readiness and enforce identical 60s cooldown window
    // without creating DB rows or leaking whether the email is registered.
    const schemaReady = await otpService.hasPasswordResetOtpsTable();
    if (!schemaReady) {
      throw new Error(
        'MIGRATION_REQUIRED: Email OTP functionality requires database migration 003 (password_reset_otps table).'
      );
    }
    otpService.getOtpHmacSecret();

    const nowMs = Date.now();
    const prevAvailableMs = nonExistentForgotCooldowns.get(normalizedEmail) || 0;
    if (prevAvailableMs > nowMs) {
      const retryAfterSeconds = Math.ceil((prevAvailableMs - nowMs) / 1000);
      throw new Error(
        `OTP_COOLDOWN_ACTIVE:${retryAfterSeconds}:Please wait ${retryAfterSeconds} seconds before requesting a new verification code.`
      );
    }
    const nextResendMs = nowMs + otpService.OTP_RESEND_COOLDOWN_SECONDS * 1000;
    const nextExpiryMs = nowMs + otpService.OTP_EXPIRY_SECONDS * 1000;
    nonExistentForgotCooldowns.set(normalizedEmail, nextResendMs);

    return {
      expiresInSeconds: otpService.OTP_EXPIRY_SECONDS,
      resendCooldownSeconds: otpService.OTP_RESEND_COOLDOWN_SECONDS,
      resendAvailableAt: new Date(nextResendMs).toISOString(),
      expiresAt: new Date(nextExpiryMs).toISOString(),
    };
  }

  const otpResult = await otpService.requestEmailOtp({
    email: normalizedEmail,
    purpose: 'forgot_password',
    customerId: customer.id,
    fullNameForEmail: customer.full_name,
  });

  return {
    expiresInSeconds: otpResult.expiresInSeconds,
    resendCooldownSeconds: otpResult.resendCooldownSeconds,
    resendAvailableAt: otpResult.resendAvailableAt,
    expiresAt: otpResult.expiresAt,
  };
}

export async function verifyPasswordResetOtp(params: {
  email: string;
  otp: string;
}): Promise<{ resetToken: string; expiresAt: string }> {
  await ensureCustomersSeeded();
  return otpService.verifyPasswordResetOtpAndIssueToken(params);
}

export async function resetPasswordWithVerifiedToken(params: {
  email: string;
  resetToken: string;
  newPassword: string;
}): Promise<SafeCustomer> {
  await ensureCustomersSeeded();

  const normalizedEmail = params.email.trim().toLowerCase();
  const nextPasswordHash = hashPassword(params.newPassword);

  const updatedRecord = await otpService.consumeResetTokenInTransaction({
    email: normalizedEmail,
    resetToken: params.resetToken,
    onAuthorized: async (connection) => {
      const [rows] = await connection.query<CustomerRow[]>(
        `SELECT ${GOOGLE_CUSTOMER_SELECT_COLUMNS}
         FROM customers
         WHERE LOWER(email) = LOWER(?)
         LIMIT 1
         FOR UPDATE`,
        [normalizedEmail]
      );

      const existing = rows[0];
      if (!existing) {
        throw new Error(
          'CUSTOMER_NOT_FOUND: No account found for the specified email address'
        );
      }

      const nextProvider: AuthProvider =
        existing.auth_provider === 'google' || existing.google_sub
          ? 'both'
          : existing.auth_provider || 'local';

      await connection.query<ResultSetHeader>(
        `UPDATE customers
         SET password_hash = ?,
             auth_provider = ?,
             email_verified = 1
         WHERE id = ?`,
        [nextPasswordHash, nextProvider, existing.id]
      );

      // Revoke all existing sessions for this customer in MySQL
      await connection.query<ResultSetHeader>(
        'DELETE FROM customer_sessions WHERE customer_id = ?',
        [existing.id]
      );

      return mapRowToCustomerRecord({
        ...existing,
        password_hash: nextPasswordHash,
        auth_provider: nextProvider,
        email_verified: 1,
      });
    },
  });

  // Synchronize in-memory customer caches & purge stale active sessions
  syncCustomerCache(updatedRecord);
  for (const [token, sess] of activeSessions.entries()) {
    if (sess.customer.id === updatedRecord.id) {
      activeSessions.delete(token);
    }
  }

  return toSafeCustomer(updatedRecord);
}
