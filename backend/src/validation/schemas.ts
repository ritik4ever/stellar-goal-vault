import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { config } from '../config';
import type { CampaignStatus, CampaignSortField, SortOrder } from '../services/campaignStore';
import { httpsOnlyUrlSchema } from './urlSafety';

extendZodWithOpenApi(z);

export const STELLAR_ACCOUNT_REGEX = /^G[A-Z2-7]{55}$/;
export const ASSET_CODE_REGEX = /^[A-Za-z0-9]{1,12}$/;
export const CAMPAIGN_ID_REGEX = /^[1-9]\d*$/;
export const TX_HASH_REGEX = /^[A-Fa-f0-9]{64}$/;

// Reusable schemas for URL-like fields that may be persisted verbatim
// and (eventually) fetched by the backend for OG image generation,
// link previews, or thumbnail rendering. See `./urlSafety.ts` for the
// full SSRF rationale and blocked-range list.

/**
 * Schema for campaign images supporting both HTTPS URLs and base64 data URLs.
 * Base64 data URLs must be JPG or PNG format and under 2MB when decoded.
 */
export const imageUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      if (value.startsWith('data:')) {
        // Validate base64 data URL
        const dataUrlMatch = value.match(/^data:image\/(jpeg|png);base64,(.+)$/);
        if (!dataUrlMatch) {
          return false;
        }

        // Estimate decoded size (base64 adds ~33% overhead)
        // A base64 string of length N encodes roughly N * 0.75 bytes
        const base64Data = dataUrlMatch[2];
        const estimatedBytes = (base64Data.length * 3) / 4;
        const maxBytes = 2 * 1024 * 1024; // 2MB

        return estimatedBytes <= maxBytes;
      }

      // For HTTPS URLs, delegate to httpsOnlyUrlSchema
      try {
        httpsOnlyUrlSchema.parse(value);
        return true;
      } catch {
        return false;
      }
    },
    {
      message: 'Image must be a valid HTTPS URL or a base64 data URL (JPG/PNG, max 2MB)',
    },
  );

export const campaignIdSchema = z
  .string()
  .trim()
  .regex(CAMPAIGN_ID_REGEX, 'Campaign ID must be a positive integer.');

export const stellarAccountIdSchema = z
  .string()
  .trim()
  .regex(
    STELLAR_ACCOUNT_REGEX,
    'Must be a valid Stellar account ID (starts with G and is exactly 56 characters).',
  );

export const assetCodeSchema = z
  .string()
  .trim()
  .regex(ASSET_CODE_REGEX, 'Asset code must be 1-12 alphanumeric characters.')
  .transform((value: string) => value.toUpperCase())
  .refine((code: string) => config.allowedAssets.includes(code), {
    message: `Asset code is not supported. Supported assets: ${config.allowedAssets.join(', ')}`,
  });

export const positiveAmountSchema = z.coerce
  .number()
  .finite('Amount must be a valid number.')
  .positive('Amount must be greater than zero.');

export const optionalPositiveIntSchema = z.coerce
  .number()
  .finite('Value must be a valid number.')
  .int('Value must be an integer.')
  .nonnegative('Value must be non-negative.')
  .optional();

export const unixTimestampSchema = z.coerce
  .number()
  .int('deadline must be a valid UNIX timestamp in seconds.')
  .positive('deadline must be a valid UNIX timestamp in seconds.');

function sanitizeInput(val: string): string {
  return val.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\//g, '&sol;');
}

const containsSqlComment = (val: string) => /--|\/\*|\*\//.test(val);
const containsScriptTag = (val: string) => /<script/i.test(val);

export const createCampaignPayloadSchema = z.object({
  creator: stellarAccountIdSchema,
  title: z
    .string()
    .trim()
    .min(4, 'Title must be at least 4 characters.')
    .max(80)
    .refine((val) => val.trim().length >= 4, 'Title cannot be only whitespace.')
    .refine((val) => !containsScriptTag(val), 'Title cannot contain script tags.')
    .refine((val) => !containsSqlComment(val), 'Title cannot contain SQL comment sequences.')
    .transform((val) => sanitizeInput(val)),
  description: z
    .string()
    .trim()
    .min(20, 'Description must be at least 20 characters.')
    .max(500)
    .refine((val) => !containsScriptTag(val), 'Description cannot contain script tags.')
    .refine((val) => !containsSqlComment(val), 'Description cannot contain SQL comment sequences.')
    .transform((val) => sanitizeInput(val)),
  acceptedTokens: z.array(assetCodeSchema).min(1, 'At least one accepted token is required.'),
  targetAmount: positiveAmountSchema,
  deadline: unixTimestampSchema,
  // Campaign metadata URLs are user-controllable (issue #308). The
  // shared `httpsOnlyUrlSchema` enforces HTTPS-only and rejects host
  // literals that target private/loopback CIDRs. Pair with
  // `assertSafeRemoteUrl` whenever the backend actually fetches these.
  // imageUrl now also accepts base64 data URLs for direct uploads.
  metadata: z
    .object({
      imageUrl: imageUrlSchema.optional(),
      externalLink: httpsOnlyUrlSchema.optional(),
    })
    .optional(),
  maxPerContributor: optionalPositiveIntSchema,
});

export const createPledgePayloadSchema = z.object({
  contributor: stellarAccountIdSchema,
  amount: positiveAmountSchema,
  assetCode: assetCodeSchema,
});

export const reconcilePledgePayloadSchema = z.object({
  contributor: stellarAccountIdSchema,
  amount: positiveAmountSchema,
  assetCode: assetCodeSchema,
  transactionHash: z
    .string()
    .trim()
    .regex(TX_HASH_REGEX, 'transactionHash must be a 64-character hex hash.'),
  confirmedAt: unixTimestampSchema.optional(),
});

export const claimCampaignPayloadSchema = z.object({
  creator: stellarAccountIdSchema,
  transactionHash: z
    .string()
    .trim()
    .regex(TX_HASH_REGEX, 'transactionHash must be a 64-character hex hash.'),
  confirmedAt: unixTimestampSchema.optional(),
});

const stellarTransactionHashSchema = z
  .string()
  .trim()
  .regex(/^[A-Fa-f0-9]{64}$/, 'txHash must be a 64-character hex string.');

const sorobanRefundMetadataSchema = z.object({
  txHash: stellarTransactionHashSchema,
  contractId: z.string().trim().min(1, 'contractId is required.'),
  networkPassphrase: z.string().trim().min(1, 'networkPassphrase is required.'),
  rpcUrl: z.string().trim().url('rpcUrl must be a valid URL.'),
  walletAddress: stellarAccountIdSchema,
  ledger: z.coerce.number().int().positive().optional(),
  createdAt: unixTimestampSchema.optional(),
  latestLedger: z.coerce.number().int().positive().optional(),
});

export const refundPayloadSchema = z.object({
  contributor: stellarAccountIdSchema,
  soroban: sorobanRefundMetadataSchema,
});

function singleCampaignListQueryParam(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return undefined;
  }
  const s = String(raw).trim();
  return s === '' ? undefined : s;
}

function parsePositiveIntegerQueryParam(
  value: unknown,
  field: 'page' | 'limit' | 'pageSize',
  max?: number,
): { ok: true; value?: number } | { ok: false; issues: z.core.$ZodIssue[] } {
  const raw = singleCampaignListQueryParam(value);
  if (raw === undefined) {
    return { ok: true };
  }

  const parsed = Number(raw);
  const issues: z.core.$ZodIssue[] = [];

  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    issues.push({
      code: 'custom',
      message: `${field} must be a positive integer.`,
      path: [field],
    });
  } else if (max !== undefined && parsed > max) {
    issues.push({
      code: 'custom',
      message: `${field} must be an integer from 1 to ${max}.`,
      path: [field],
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return { ok: true, value: parsed };
}

/**
 * Parses optional `page` and `limit` for GET /api/campaigns.
 * Omitting both means no pagination (caller lists the full filtered set).
 * Supplying only one is invalid (400).
 */
export function parseCampaignListPaginationQuery(query: {
  page?: unknown;
  limit?: unknown;
}): { ok: true; page?: number; limit?: number } | { ok: false; issues: z.core.$ZodIssue[] } {
  const pageStr = singleCampaignListQueryParam(query.page);
  const limitStr = singleCampaignListQueryParam(query.limit);

  if (pageStr === undefined && limitStr === undefined) {
    return { ok: true };
  }
  if (pageStr === undefined || limitStr === undefined) {
    return {
      ok: false,
      issues: [
        {
          code: 'custom',
          message: 'Pagination requires both page and limit query parameters.',
          path: pageStr === undefined ? ['page'] : ['limit'],
        },
      ],
    };
  }

  const pageNum = Number(pageStr);
  const limitNum = Number(limitStr);
  const issues: z.core.$ZodIssue[] = [];

  if (!Number.isFinite(pageNum) || !Number.isInteger(pageNum) || pageNum < 1) {
    issues.push({
      code: 'custom',
      message: 'page must be a positive integer.',
      path: ['page'],
    });
  }
  if (!Number.isFinite(limitNum) || !Number.isInteger(limitNum) || limitNum < 1 || limitNum > 100) {
    issues.push({
      code: 'custom',
      message: 'limit must be an integer from 1 to 100.',
      path: ['limit'],
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return { ok: true, page: pageNum, limit: limitNum };
}

export function parseHistoryPaginationQuery(query: {
  page?: unknown;
  pageSize?: unknown;
}): { ok: true; page: number; pageSize: number } | { ok: false; issues: z.core.$ZodIssue[] } {
  const parsedPage = parsePositiveIntegerQueryParam(query.page, 'page');
  const parsedPageSize = parsePositiveIntegerQueryParam(query.pageSize, 'pageSize', 100);
  const issues: z.core.$ZodIssue[] = [];

  if (!parsedPage.ok) {
    issues.push(...parsedPage.issues);
  }
  if (!parsedPageSize.ok) {
    issues.push(...parsedPageSize.issues);
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    page: parsedPage.ok ? (parsedPage.value ?? 1) : 1,
    pageSize: parsedPageSize.ok ? (parsedPageSize.value ?? 20) : 20,
  };
}

export function parsePledgeListPaginationQuery(query: {
  page?: unknown;
  limit?: unknown;
}): { ok: true; page: number; limit: number } | { ok: false; issues: z.core.$ZodIssue[] } {
  const parsedPage = parsePositiveIntegerQueryParam(query.page, 'page');
  const parsedLimit = parsePositiveIntegerQueryParam(query.limit, 'limit', 100);
  const issues: z.core.$ZodIssue[] = [];

  if (!parsedPage.ok) {
    issues.push(...parsedPage.issues);
  }
  if (!parsedLimit.ok) {
    issues.push(...parsedLimit.issues);
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    page: parsedPage.ok ? (parsedPage.value ?? 1) : 1,
    limit: parsedLimit.ok ? (parsedLimit.value ?? 10) : 10,
  };
}
export function parseContributorPledgesQuery(params: {
  address: unknown;
  page?: unknown;
  limit?: unknown;
}):
  | { ok: true; address: string; page: number; limit: number }
  | { ok: false; issues: z.core.$ZodIssue[] } {
  const issues: z.core.$ZodIssue[] = [];
  let address = '';

  const addressResult = stellarAccountIdSchema.safeParse(params.address);
  if (!addressResult.success) {
    issues.push({
      code: 'custom',
      message: 'Must be a valid Stellar account ID (starts with G and is exactly 56 characters).',
      path: ['address'],
    });
  } else {
    address = addressResult.data;
  }

  const pagination = parsePledgeListPaginationQuery({
    page: params.page,
    limit: params.limit,
  });
  if (!pagination.ok) {
    issues.push(...pagination.issues);
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const page = pagination.ok ? pagination.page : 1;
  const limit = pagination.ok ? pagination.limit : 10;

  return {
    ok: true,
    address,
    page,
    limit,
  };
}

export const contributorPledgeSchema = z.object({
  campaignId: campaignIdSchema,
  campaignName: z.string(),
  status: z.enum(['open', 'funded', 'claimed', 'failed']),
  amount: positiveAmountSchema,
  assetCode: assetCodeSchema,
  refundedAt: unixTimestampSchema.nullable().optional(),
});

export const contributorPledgesResponseSchema = z.object({
  pledges: z.array(contributorPledgeSchema),
  page: z.number(),
  limit: z.number(),
  total: z.number(),
});

function parseIso8601Timestamp(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }

  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp) ? Math.floor(timestamp / 1000) : null;
}

function parseAssetCodes(value: unknown): string[] | null {
  if (typeof value !== 'string') {
    return null;
  }

  const codes = value
    .split(',')
    .map((code) => code.trim().toUpperCase())
    .filter((code) => code.length > 0);
  return codes.length > 0 ? codes : null;
}

export interface CampaignListQueryParams {
  page?: number;
  limit?: number;
  q?: string;
  search?: string;
  asset?: string[];
  status?: CampaignStatus;
  sort?: CampaignSortField;
  order?: SortOrder;
  includeDeleted?: boolean;
  createdAfter?: number;
  createdBefore?: number;
}

export const CAMPAIGN_LIST_QUERY_PARAMS = [
  'page',
  'limit',
  'search',
  'q',
  'asset',
  'status',
  'sort',
  'sortBy',
  'order',
  'includeDeleted',
  'include_archived',
  'createdAfter',
  'createdBefore',
] as const;

const CAMPAIGN_LIST_SEARCH_MAX_LENGTH = 200;

export function parseCampaignListQuery(
  query: Record<string, unknown>,
): { ok: true; data: CampaignListQueryParams } | { ok: false; issues: z.core.$ZodIssue[] } {
  const issues: z.core.$ZodIssue[] = [];

  // Reject unknown and non-scalar query parameters instead of ignoring them.
  // Silently dropping an unsupported filter makes the caller believe it was
  // applied, and repeated/nested parameters are ambiguous. Keys are reported
  // in sorted order so identical requests produce identical error details.
  for (const key of Object.keys(query).sort()) {
    if (!(CAMPAIGN_LIST_QUERY_PARAMS as readonly string[]).includes(key)) {
      issues.push({
        code: 'custom',
        message: `Unsupported query parameter: ${key}. Supported parameters: ${CAMPAIGN_LIST_QUERY_PARAMS.join(', ')}.`,
        path: ['query'],
      });
      continue;
    }
    const value = query[key];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      issues.push({
        code: 'custom',
        message: `${key} must be provided at most once as a single value.`,
        path: [key],
      });
    }
  }

  const pageStr = singleCampaignListQueryParam(query.page);
  const limitStr = singleCampaignListQueryParam(query.limit);
  let page: number | undefined;
  let limit: number | undefined;

  if (pageStr === undefined && limitStr === undefined) {
    // Unpaginated lists are supported when both parameters are omitted.
  } else if (pageStr === undefined || limitStr === undefined) {
    issues.push({
      code: 'custom',
      message: 'Pagination requires both page and limit query parameters.',
      path: pageStr === undefined ? ['page'] : ['limit'],
    });
  } else {
    const pageNum = Number(pageStr);
    const limitNum = Number(limitStr);
    if (!Number.isFinite(pageNum) || !Number.isInteger(pageNum) || pageNum < 1) {
      issues.push({ code: 'custom', message: 'page must be a positive integer.', path: ['page'] });
    } else {
      page = pageNum;
    }
    if (
      !Number.isFinite(limitNum) ||
      !Number.isInteger(limitNum) ||
      limitNum < 1 ||
      limitNum > 100
    ) {
      issues.push({
        code: 'custom',
        message: 'limit must be an integer from 1 to 100.',
        path: ['limit'],
      });
    } else {
      limit = limitNum;
    }
  }

  const searchRaw = normalizeQueryValue(query.search);
  const qRaw = normalizeQueryValue(query.q);
  if (searchRaw !== undefined && searchRaw.length > CAMPAIGN_LIST_SEARCH_MAX_LENGTH) {
    issues.push({
      code: 'custom',
      message: `search must be at most ${CAMPAIGN_LIST_SEARCH_MAX_LENGTH} characters.`,
      path: ['search'],
    });
  }
  if (qRaw !== undefined && qRaw.length > CAMPAIGN_LIST_SEARCH_MAX_LENGTH) {
    issues.push({
      code: 'custom',
      message: `q must be at most ${CAMPAIGN_LIST_SEARCH_MAX_LENGTH} characters.`,
      path: ['q'],
    });
  }
  const search =
    searchRaw !== undefined && searchRaw.length <= CAMPAIGN_LIST_SEARCH_MAX_LENGTH
      ? searchRaw
      : undefined;
  const q =
    qRaw !== undefined && qRaw.length <= CAMPAIGN_LIST_SEARCH_MAX_LENGTH ? qRaw : undefined;
  const assetCodes = parseAssetCodes(query.asset);
  let asset: string[] | undefined;
  if (query.asset !== undefined && assetCodes === null) {
    issues.push({
      code: 'custom',
      message: 'asset must be a comma-separated list of valid asset codes.',
      path: ['asset'],
    });
  } else if (assetCodes) {
    const validCodes = assetCodes.filter((code) => config.allowedAssets.includes(code));
    if (validCodes.length !== assetCodes.length) {
      issues.push({
        code: 'custom',
        message: `Invalid asset code(s). Supported assets: ${config.allowedAssets.join(', ')}`,
        path: ['asset'],
      });
    } else {
      asset = validCodes;
    }
  }

  const statusValue = normalizeQueryValue(query.status)?.toLowerCase();
  const statuses: CampaignStatus[] = ['open', 'funded', 'claimed', 'failed'];
  let status: CampaignStatus | undefined;
  if (statusValue !== undefined) {
    if (!statuses.includes(statusValue as CampaignStatus)) {
      issues.push({
        code: 'custom',
        message: `status must be one of: ${statuses.join(', ')}`,
        path: ['status'],
      });
    } else {
      status = statusValue as CampaignStatus;
    }
  }

  const sortByRaw = normalizeQueryValue(query.sortBy);
  const sortRaw = normalizeQueryValue(query.sort);
  const sortFields: CampaignSortField[] = [
    'createdAt',
    'deadline',
    'pledgedAmount',
    'targetAmount',
    'percentFunded',
  ];
  let sort: CampaignSortField | undefined;
  if (sortByRaw !== undefined) {
    if (!sortFields.includes(sortByRaw as CampaignSortField)) {
      issues.push({
        code: 'custom',
        message: `sortBy must be one of: ${sortFields.join(', ')}`,
        path: ['sortBy'],
      });
    } else {
      sort = sortByRaw as CampaignSortField;
    }
  }
  if (sortRaw !== undefined) {
    if (!sortFields.includes(sortRaw as CampaignSortField)) {
      issues.push({
        code: 'custom',
        message: `sort must be one of: ${sortFields.join(', ')}`,
        path: ['sort'],
      });
    } else if (sort === undefined) {
      sort = sortRaw as CampaignSortField;
    }
  }

  const orderValue = normalizeQueryValue(query.order);
  const orders: SortOrder[] = ['asc', 'desc'];
  let order: SortOrder | undefined;
  if (orderValue !== undefined) {
    if (!orders.includes(orderValue as SortOrder)) {
      issues.push({
        code: 'custom',
        message: `order must be one of: ${orders.join(', ')}`,
        path: ['order'],
      });
    } else {
      order = orderValue as SortOrder;
    }
  }

  // `includeDeleted` is the canonical param; `include_archived` is accepted as an
  // alias so archived/soft-deleted campaigns can be included in the campaign list.
  const includeDeletedValue =
    singleCampaignListQueryParam(query.includeDeleted) ??
    singleCampaignListQueryParam(query.include_archived);
  let includeDeleted: boolean | undefined;
  if (includeDeletedValue !== undefined) {
    if (includeDeletedValue !== 'true' && includeDeletedValue !== 'false') {
      issues.push({
        code: 'custom',
        message: "includeDeleted (or include_archived) must be 'true' or 'false'.",
        path: ['includeDeleted'],
      });
    } else {
      includeDeleted = includeDeletedValue === 'true';
    }
  }

  const createdAfterValue = normalizeQueryValue(query.createdAfter);
  const createdBeforeValue = normalizeQueryValue(query.createdBefore);
  let createdAfter: number | undefined;
  let createdBefore: number | undefined;
  if (createdAfterValue !== undefined) {
    createdAfter = parseIso8601Timestamp(createdAfterValue) ?? undefined;
    if (createdAfter === undefined) {
      issues.push({
        code: 'custom',
        message: 'createdAfter must be a valid ISO 8601 timestamp.',
        path: ['createdAfter'],
      });
    }
  }
  if (createdBeforeValue !== undefined) {
    createdBefore = parseIso8601Timestamp(createdBeforeValue) ?? undefined;
    if (createdBefore === undefined) {
      issues.push({
        code: 'custom',
        message: 'createdBefore must be a valid ISO 8601 timestamp.',
        path: ['createdBefore'],
      });
    }
  }

  if (createdAfter !== undefined && createdBefore !== undefined && createdAfter > createdBefore) {
    issues.push({
      code: 'custom',
      message: 'createdAfter must not be later than createdBefore.',
      path: ['createdAfter'],
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    data: {
      page,
      limit,
      q,
      search,
      asset,
      status,
      sort,
      order,
      includeDeleted,
      createdAfter,
      createdBefore,
    },
  };
}

export function parseTimelineQuery(query: {
  cursor?: unknown;
  limit?: unknown;
}): { ok: true; cursor?: string; limit: number } | { ok: false; issues: z.core.$ZodIssue[] } {
  const issues: z.core.$ZodIssue[] = [];

  let cursor: string | undefined;
  if (query.cursor !== undefined) {
    if (typeof query.cursor !== 'string' || query.cursor === '') {
      issues.push({
        code: 'custom',
        message: 'Cursor must be a non-empty string.',
        path: ['cursor'],
      } as z.core.$ZodIssue);
    } else {
      cursor = query.cursor;
    }
  }

  const parsedLimit = parsePositiveIntegerQueryParam(query.limit, 'limit', 100);
  if (!parsedLimit.ok) {
    issues.push(...parsedLimit.issues);
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    cursor,
    limit: parsedLimit.ok ? (parsedLimit.value ?? 20) : 20,
  };
}

/**
 * Parses the query string of `GET /api/campaigns/:id/analytics`.
 *
 * The analytics endpoint is a pure read over one campaign and takes no
 * query parameters. Accepting arbitrary keys would let callers silently
 * request behaviour that does not exist (for example `?page=2`, which would
 * look like pagination but be ignored), so any supplied key is rejected at
 * the API boundary with a deterministic 400 instead of being dropped.
 */
export function parseCampaignAnalyticsQuery(
  query: Record<string, unknown>,
): { ok: true } | { ok: false; issues: z.core.$ZodIssue[] } {
  const unsupportedKeys = Object.keys(query).sort();
  if (unsupportedKeys.length === 0) {
    return { ok: true };
  }

  return {
    ok: false,
    issues: unsupportedKeys.map((key) => ({
      code: 'custom' as const,
      message: `Unsupported query parameter: ${key}. This endpoint accepts no query parameters.`,
      path: ['query'],
    })),
  };
}

/**
 * Parses the query string of `GET /api/campaigns/:id` (issue #848).
 *
 * The campaign detail read model takes no query parameters: it always returns
 * the campaign, its progress and a bounded pledge preview. Silently ignoring
 * unknown keys makes a caller believe a filter, expansion or pagination option
 * was applied when it was not (for example `?includeHistory=true` or
 * `?pledgeLimit=50`), so every supplied key is rejected at the API boundary
 * with a deterministic 400 instead of being dropped.
 *
 * Keys are reported in sorted order so two identical requests always produce
 * byte-identical error details.
 */
export function parseCampaignDetailQuery(
  query: Record<string, unknown>,
): { ok: true } | { ok: false; issues: z.core.$ZodIssue[] } {
  const unsupportedKeys = Object.keys(query).sort();
  if (unsupportedKeys.length === 0) {
    return { ok: true };
  }

  return {
    ok: false,
    issues: unsupportedKeys.map((key) => ({
      code: 'custom' as const,
      message: `Unsupported query parameter: ${key}. This endpoint accepts no query parameters.`,
      path: ['query'],
    })),
  };
}

/**
 * Rejects a request payload on a read-only endpoint (issue #848).
 *
 * `GET /api/campaigns/:id` reads nothing from the request body. Accepting one
 * silently would let a caller send a filter/target object that looks applied
 * but is discarded, so a non-empty body is a client error. An absent body and
 * the empty object the JSON body parser produces for body-less requests (or
 * for `{}`) are both accepted, which keeps normal GET clients unaffected.
 */
export function parseEmptyBody(
  body: unknown,
): { ok: true } | { ok: false; issues: z.core.$ZodIssue[] } {
  if (body === undefined || body === null) {
    return { ok: true };
  }

  if (typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === 0) {
    return { ok: true };
  }

  return {
    ok: false,
    issues: [
      {
        code: 'custom' as const,
        message: 'This endpoint does not accept a request body.',
        path: ['body'],
      },
    ],
  };
}

/**
 * Parses optional `page` and `limit` for `GET /api/health/deep`.
 *
 * The deep health response exposes an ordered `components` collection
 * (db, soroban, contract, indexer). Pagination is opt-out: page defaults to 1
 * and limit defaults to 20, which exceeds the number of components, so a
 * request without parameters returns every component exactly as before.
 * Both parameters must be integers and limit is bounded to 1..100. Invalid or
 * out-of-range values are rejected with a 400 rather than silently clamped, so
 * a caller never receives a page it did not ask for.
 */
export function parseHealthPaginationQuery(query: {
  page?: unknown;
  limit?: unknown;
}): { ok: true; page: number; limit: number } | { ok: false; issues: z.core.$ZodIssue[] } {
  const parsedPage = parsePositiveIntegerQueryParam(query.page, 'page');
  const parsedLimit = parsePositiveIntegerQueryParam(query.limit, 'limit', 100);
  const issues: z.core.$ZodIssue[] = [];

  if (!parsedPage.ok) {
    issues.push(...parsedPage.issues);
  }
  if (!parsedLimit.ok) {
    issues.push(...parsedLimit.issues);
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    page: parsedPage.ok ? (parsedPage.value ?? 1) : 1,
    limit: parsedLimit.ok ? (parsedLimit.value ?? 20) : 20,
  };
}

export type ValidationIssue = {
  field: string;
  message: string;
};

export function zodIssuesToValidationIssues(issues: z.ZodIssue[]): ValidationIssue[] {
  return issues.map((issue) => ({
    field: issue.path.length > 0 ? issue.path.join('.') : 'body',
    message: issue.message,
  }));
}

export function zodIssuesToErrorMessage(issues: z.ZodIssue[]): string {
  return zodIssuesToValidationIssues(issues)
    .map(({ field, message }) => `${field}: ${message}`)
    .join('; ');
}

export function normalizeQueryValue(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export const COMMENT_ID_REGEX = /^[1-9]\d*$/;

export const commentIdSchema = z
  .string()
  .trim()
  .regex(COMMENT_ID_REGEX, 'Comment ID must be a positive integer.');

export const createCommentPayloadSchema = z.object({
  author: stellarAccountIdSchema,
  content: z
    .string()
    .trim()
    .min(1, 'Comment content cannot be empty.')
    .max(500, 'Comment content cannot exceed 500 characters.'),
});

export const deleteCommentPayloadSchema = z.object({
  requestor: stellarAccountIdSchema,
});

export function parseCommentListPaginationQuery(query: {
  page?: unknown;
  limit?: unknown;
}): { ok: true; page: number; limit: number } | { ok: false; issues: z.core.$ZodIssue[] } {
  const parsedPage = parsePositiveIntegerQueryParam(query.page, 'page');
  const parsedLimit = parsePositiveIntegerQueryParam(query.limit, 'limit', 100);
  const issues: z.core.$ZodIssue[] = [];

  if (!parsedPage.ok) issues.push(...parsedPage.issues);
  if (!parsedLimit.ok) issues.push(...parsedLimit.issues);

  if (issues.length > 0) return { ok: false, issues };

  return {
    ok: true,
    page: parsedPage.ok ? (parsedPage.value ?? 1) : 1,
    limit: parsedLimit.ok ? (parsedLimit.value ?? 20) : 20,
  };
}
