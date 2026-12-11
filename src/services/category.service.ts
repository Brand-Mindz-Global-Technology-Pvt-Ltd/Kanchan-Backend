import crypto from 'node:crypto';
import type { RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { pool } from '../config/db.ts';
import type { Category, CategoryStatus, CreateCategoryInput, UpdateCategoryInput } from '../types/category.types.ts';

interface CategoryRow extends RowDataPacket {
  id: string;
  name: string;
  description: string;
  image: string;
  product_count: number;
  status: CategoryStatus;
  created_at?: Date;
  updated_at?: Date;
}

function mapRowToCategory(row: CategoryRow): Category {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    image: row.image,
    productCount: Number(row.product_count) || 0,
    status: row.status,
  };
}

const CATEGORY_SELECT_BASE = `
  SELECT
    c.id,
    c.name,
    c.description,
    c.image,
    COUNT(DISTINCT p.id) AS product_count,
    c.status
  FROM categories c
  LEFT JOIN products p
    ON (
      p.category_id = c.id
      OR (p.category_id IS NULL AND LOWER(TRIM(p.category)) = LOWER(TRIM(c.name)))
    )
`;

export const getAllCategories = async (filters?: {
  status?: string | undefined;
  search?: string | undefined;
}): Promise<Category[]> => {
  let query = CATEGORY_SELECT_BASE;
  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (filters?.status && filters.status.trim().toLowerCase() !== 'all') {
    conditions.push('LOWER(c.status) = LOWER(?)');
    params.push(filters.status.trim());
  }

  if (filters?.search && filters.search.trim()) {
    conditions.push('(LOWER(c.name) LIKE ? OR LOWER(c.description) LIKE ?)');
    const term = `%${filters.search.trim().toLowerCase()}%`;
    params.push(term, term);
  }

  if (conditions.length > 0) {
    query += ' WHERE ' + conditions.join(' AND ');
  }

  query += ' GROUP BY c.id, c.name, c.description, c.image, c.status, c.created_at ORDER BY c.created_at ASC, c.id ASC';

  const [rows] = await pool.query<CategoryRow[]>(query, params);
  return rows.map(mapRowToCategory);
};

export const getCategoryById = async (id: string): Promise<Category | undefined> => {
  const [rows] = await pool.query<CategoryRow[]>(
    `${CATEGORY_SELECT_BASE}
     WHERE c.id = ?
     GROUP BY c.id, c.name, c.description, c.image, c.status
     LIMIT 1`,
    [id]
  );

  const row = rows[0];
  return row ? mapRowToCategory(row) : undefined;
};

export const getCategoryByName = async (
  name: string,
  excludeId?: string
): Promise<Category | undefined> => {
  let query = `${CATEGORY_SELECT_BASE} WHERE LOWER(c.name) = LOWER(?)`;
  const params: (string | number)[] = [name.trim()];

  if (excludeId) {
    query += ' AND c.id != ?';
    params.push(excludeId);
  }

  query += ' GROUP BY c.id, c.name, c.description, c.image, c.status LIMIT 1';

  const [rows] = await pool.query<CategoryRow[]>(query, params);
  const row = rows[0];
  return row ? mapRowToCategory(row) : undefined;
};

export const createCategory = async (input: CreateCategoryInput): Promise<Category> => {
  const trimmedName = input.name.trim();
  const id = `cat-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const description = input.description !== undefined ? input.description.trim() : '';
  const image = input.image !== undefined ? input.image.trim() : '';
  const initialProductCount = input.productCount ?? 0;
  const status = input.status || 'Active';

  await pool.query<ResultSetHeader>(
    `INSERT INTO categories (id, name, description, image, product_count, status)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, trimmedName, description, image, initialProductCount, status]
  );

  const created = await getCategoryById(id);
  return (
    created ?? {
      id,
      name: trimmedName,
      description,
      image,
      productCount: initialProductCount,
      status,
    }
  );
};

export const updateCategory = async (
  id: string,
  input: UpdateCategoryInput
): Promise<Category | null> => {
  const existing = await getCategoryById(id);
  if (!existing) {
    return null;
  }

  const updatedName = input.name !== undefined ? input.name.trim() : existing.name;
  const updatedDesc = input.description !== undefined ? input.description.trim() : existing.description;
  const updatedImage = input.image !== undefined ? input.image.trim() : existing.image;
  const updatedStatus = input.status !== undefined ? input.status : (existing.status || 'Active');

  const assignments = ['name = ?', 'description = ?', 'image = ?', 'status = ?'];
  const params: (string | number)[] = [updatedName, updatedDesc, updatedImage, updatedStatus];

  if (input.productCount !== undefined) {
    assignments.push('product_count = ?');
    params.push(input.productCount);
  }

  params.push(id);

  await pool.query<ResultSetHeader>(
    `UPDATE categories
     SET ${assignments.join(', ')}
     WHERE id = ?`,
    params
  );

  const updated = await getCategoryById(id);
  return (
    updated ?? {
      id,
      name: updatedName,
      description: updatedDesc,
      image: updatedImage,
      productCount: existing.productCount,
      status: updatedStatus,
    }
  );
};

export const deleteCategory = async (id: string): Promise<boolean> => {
  const [result] = await pool.query<ResultSetHeader>(
    'DELETE FROM categories WHERE id = ?',
    [id]
  );

  return (result.affectedRows ?? 0) > 0;
};
