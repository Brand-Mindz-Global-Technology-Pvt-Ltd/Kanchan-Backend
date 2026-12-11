import type { IncomingMessage, ServerResponse } from 'node:http';
import * as categoryService from '../services/category.service.ts';
import type { CreateCategoryInput, UpdateCategoryInput } from '../types/category.types.ts';
import { sendJson, parseJsonBody } from '../middleware/http.middleware.ts';

export const getAll = async (
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL
): Promise<void> => {
  try {
    const status = url.searchParams.get('status') ?? undefined;
    const search = url.searchParams.get('search') ?? undefined;
    const categories = await categoryService.getAllCategories({ status, search });

    sendJson(res, 200, {
      success: true,
      count: categories.length,
      data: categories,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    sendJson(res, 500, { success: false, error: message });
  }
};

export const getById = async (
  _req: IncomingMessage,
  res: ServerResponse,
  id: string
): Promise<void> => {
  try {
    const category = await categoryService.getCategoryById(id);
    if (!category) {
      sendJson(res, 404, {
        success: false,
        error: `Category with ID '${id}' not found`,
      });
      return;
    }

    sendJson(res, 200, {
      success: true,
      data: category,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    sendJson(res, 500, { success: false, error: message });
  }
};

function validateCategoryFields(
  body: CreateCategoryInput | UpdateCategoryInput,
  requireName: boolean
): string | null {
  const record = body as Record<string, unknown>;

  if (requireName) {
    if (!record.name || typeof record.name !== 'string' || !record.name.trim()) {
      return "Validation failed: 'name' is required and must be a non-empty string";
    }
  } else if (record.name !== undefined) {
    if (typeof record.name !== 'string' || !record.name.trim()) {
      return "Validation failed: 'name' must be a non-empty string";
    }
  }

  if (typeof record.name === 'string' && record.name.trim().length > 100) {
    return "Validation failed: 'name' must be 100 characters or fewer";
  }

  if (record.description !== undefined && typeof record.description !== 'string') {
    return "Validation failed: 'description' must be a string";
  }

  if (record.image !== undefined) {
    if (typeof record.image !== 'string') {
      return "Validation failed: 'image' must be a string";
    }
    if (record.image.trim().length > 500) {
      return "Validation failed: 'image' must be 500 characters or fewer";
    }
  }

  if (record.productCount !== undefined) {
    if (
      typeof record.productCount !== 'number' ||
      !Number.isInteger(record.productCount) ||
      record.productCount < 0
    ) {
      return "Validation failed: 'productCount' must be a non-negative integer";
    }
  }

  if (record.status !== undefined && record.status !== 'Active' && record.status !== 'Inactive') {
    return "Validation failed: 'status' must be either 'Active' or 'Inactive'";
  }

  return null;
}

export const create = async (
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> => {
  try {
    const body = await parseJsonBody<CreateCategoryInput>(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, {
        success: false,
        error: 'Invalid or empty JSON request body',
      });
      return;
    }

    const validationError = validateCategoryFields(body, true);
    if (validationError) {
      sendJson(res, 400, {
        success: false,
        error: validationError,
      });
      return;
    }

    const trimmedName = body.name.trim();
    const existing = await categoryService.getCategoryByName(trimmedName);
    if (existing) {
      sendJson(res, 400, {
        success: false,
        error: `Validation failed: A category with name '${trimmedName}' already exists`,
      });
      return;
    }

    const newCategory = await categoryService.createCategory(body);
    sendJson(res, 201, {
      success: true,
      message: 'Category created successfully',
      data: newCategory,
    });
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    if (err?.code === 'ER_DUP_ENTRY') {
      sendJson(res, 400, {
        success: false,
        error: 'Validation failed: A category with this name already exists',
      });
      return;
    }
    const message = err?.message || 'Invalid JSON format';
    sendJson(res, 400, { success: false, error: message });
  }
};

export const update = async (
  req: IncomingMessage,
  res: ServerResponse,
  id: string
): Promise<void> => {
  try {
    const body = await parseJsonBody<UpdateCategoryInput>(req);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, {
        success: false,
        error: 'Invalid or empty JSON request body',
      });
      return;
    }

    const validationError = validateCategoryFields(body, false);
    if (validationError) {
      sendJson(res, 400, {
        success: false,
        error: validationError,
      });
      return;
    }

    if (body.name !== undefined) {
      const duplicate = await categoryService.getCategoryByName(body.name, id);
      if (duplicate) {
        sendJson(res, 400, {
          success: false,
          error: `Validation failed: A category with name '${body.name.trim()}' already exists`,
        });
        return;
      }
    }

    const updated = await categoryService.updateCategory(id, body);
    if (!updated) {
      sendJson(res, 404, {
        success: false,
        error: `Category with ID '${id}' not found`,
      });
      return;
    }

    sendJson(res, 200, {
      success: true,
      message: 'Category updated successfully',
      data: updated,
    });
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    if (err?.code === 'ER_DUP_ENTRY') {
      sendJson(res, 400, {
        success: false,
        error: 'Validation failed: A category with this name already exists',
      });
      return;
    }
    const message = err?.message || 'Invalid JSON format';
    sendJson(res, 400, { success: false, error: message });
  }
};

export const remove = async (
  _req: IncomingMessage,
  res: ServerResponse,
  id: string
): Promise<void> => {
  try {
    const deleted = await categoryService.deleteCategory(id);
    if (!deleted) {
      sendJson(res, 404, {
        success: false,
        error: `Category with ID '${id}' not found`,
      });
      return;
    }

    sendJson(res, 200, {
      success: true,
      message: `Category with ID '${id}' deleted successfully`,
    });
  } catch (error: unknown) {
    const err = error as { code?: string; errno?: number; message?: string };
    if (err?.code === 'ER_ROW_IS_REFERENCED_2' || err?.errno === 1451) {
      sendJson(res, 400, {
        success: false,
        error: `Cannot delete category with ID '${id}' because it contains associated products`,
      });
      return;
    }
    const message = err?.message || 'Unknown error';
    sendJson(res, 500, { success: false, error: message });
  }
};
