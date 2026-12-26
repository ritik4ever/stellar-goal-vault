import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  extendZodWithOpenApi,
} from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import { config } from './config';
import {
  campaignIdSchema,
  claimCampaignPayloadSchema,
  createCampaignPayloadSchema,
  createPledgePayloadSchema,
  reconcilePledgePayloadSchema,
  refundPayloadSchema,
} from './validation/schemas';

extendZodWithOpenApi(z);

const registry = new OpenAPIRegistry();
const bearerAuth = registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'API key',
  description: 'Use the API key as a Bearer token in the Authorization header.',
});

// ---------------------------------------------------------------------------
// Shared primitive schemas
// ---------------------------------------------------------------------------

const stellarAddressSchema = z
  .string()
  .regex(/^G[A-Z2-7]{55}$/)
  .openapi({
    description: 'A 56-character Stellar public key (G...).',
    example: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  });

const assetCodeSchema = z
  .string()
  .regex(/^[A-Z0-9]{1,12}$/)
  .openapi({ description: 'Accepted Stellar asset code.', example: 'USDC' });

const txHashSchema = z
  .string()
  .regex(/^[A-Fa-f0-9]{64}$/)
  .openapi({
    description: 'A 64-character hexadecimal transaction hash.',
    example: 'a'.repeat(64),
  });

const unixTimestampSchema = z.number().int().positive().openapi({
  description: 'Unix timestamp in seconds.',
  example: 1735689600,
});

const paginationSchema = z.object({
  total: z
    .number()
    .int()
    .openapi({ description: 'Total number of items matching the query.', example: 42 }),
  page: z.number().int().openapi({ description: 'Current page (1-based).', example: 1 }),
  limit: z.number().int().openapi({ description: 'Number of items per page.', example: 10 }),
  totalPages: z.number().int().openapi({ description: 'Total number of pages.', example: 5 }),
  hasPreviousPage: z.boolean().openapi({
    description: 'Whether a previous page exists for this paginated request.',
    example: false,
  }),
  hasNextPage: z.boolean().openapi({
    description: 'Whether a later page exists for this paginated request.',
    example: true,
  }),
});

const analyticsPaginationSchema = z
  .object({
    page: z.number().int().openapi({ description: 'Current page (1-based).', example: 1 }),
    limit: z.number().int().openapi({ description: 'Number of items per page.', example: 10 }),
    total: z
      .number()
      .int()
      .openapi({ description: 'Total number of items matching the query.', example: 42 }),
    totalPages: z.number().int().openapi({ description: 'Total number of pages.', example: 5 }),
    hasPreviousPage: z.boolean().openapi({
      description: 'Whether a previous page exists for this paginated request.',
      example: false,
    }),
    hasNextPage: z.boolean().openapi({
      description: 'Whether a later page exists for this paginated request.',
      example: true,
    }),
  })
  .openapi('AnalyticsPagination');

const apiErrorSchema = z
  .object({
    success: z.literal(false),
    error: z.object({
      code: z.string().openapi({
        description: 'Stable machine-readable error code.',
        example: 'VALIDATION_ERROR',
      }),
      message: z.string().openapi({
        description: 'Client-safe message; unexpected failures use a generic message.',
        example: 'page must be a positive integer.',
      }),
      details: z
        .array(
          z.object({
            field: z.string().openapi({ example: 'page' }),
            message: z.string().openapi({ example: 'page must be a positive integer.' }),
          }),
        )
        .optional(),
      requestId: z.string().optional().openapi({
        description: 'Correlation ID also returned in the X-Request-Id response header.',
        example: 'req-123',
      }),
    }),
  })
  .openapi({
    description:
      'Standard error envelope. Internal exception messages, stacks, and secret material are not returned.',
  });

// ---------------------------------------------------------------------------
// Domain schemas
// ---------------------------------------------------------------------------

const campaignProgressSchema = z
  .object({
    status: z.enum(['open', 'funded', 'claimed', 'failed']).openapi({ example: 'open' }),
    percentFunded: z.number().openapi({ example: 45.5 }),
    remainingAmount: z.number().openapi({ example: 54.5 }),
    pledgeCount: z.number().int().openapi({ example: 12 }),
    hoursLeft: z.number().openapi({ example: 72 }),
    canPledge: z.boolean().openapi({ example: true }),
    canClaim: z.boolean().openapi({ example: false }),
    canRefund: z.boolean().openapi({ example: false }),
  })
  .openapi('CampaignProgress');

const campaignMetadataSchema = z
  .object({
    imageUrl: z.string().url().optional(),
    externalLink: z.string().url().optional(),
  })
  .optional()
  .openapi({ description: 'Optional campaign media / link metadata.' });

const campaignSchema = z
  .object({
    id: z.string().openapi({ description: 'Numeric campaign identifier.', example: '1' }),
    creator: stellarAddressSchema,
    title: z.string().openapi({ example: 'Clean Water Initiative' }),
    description: z.string().openapi({ example: 'Raising funds to provide clean water access.' }),
    acceptedTokens: z.array(assetCodeSchema).openapi({ example: ['USDC', 'XLM'] }),
    assetCode: assetCodeSchema.openapi({
      description: 'Primary asset code (backward compatibility).',
      example: 'USDC',
    }),
    targetAmount: z.number().positive().openapi({ example: 1000 }),
    pledgedAmount: z.number().openapi({ example: 455 }),
    deadline: unixTimestampSchema,
    createdAt: unixTimestampSchema,
    claimedAt: unixTimestampSchema.optional(),
    failedAt: unixTimestampSchema.optional(),
    deletedAt: unixTimestampSchema.optional(),
    metadata: campaignMetadataSchema,
    maxPerContributor: z.number().int().positive().optional().openapi({ example: 500 }),
    tokenBalances: z
      .record(z.string(), z.number())
      .optional()
      .openapi({ example: { USDC: 455, XLM: 0 } }),
    progress: campaignProgressSchema,
    pledges: z
      .array(
        z.object({
          id: z.number().int(),
          campaignId: z.string(),
          contributor: stellarAddressSchema,
          amount: z.number().positive(),
          assetCode: assetCodeSchema,
          createdAt: unixTimestampSchema,
          refundedAt: unixTimestampSchema.optional(),
          transactionHash: z.string().optional(),
        }),
      )
      .optional()
      .openapi({ description: 'Recent pledges included on campaign detail responses.' }),
  })
  .openapi('Campaign');

const pledgeSchema = z
  .object({
    id: z.number().int().openapi({ example: 1 }),
    campaignId: z.string().openapi({ example: '1' }),
    contributor: stellarAddressSchema,
    amount: z.number().positive().openapi({ example: 50 }),
    assetCode: assetCodeSchema,
    createdAt: unixTimestampSchema,
    refundedAt: unixTimestampSchema.optional(),
    transactionHash: z.string().optional(),
  })
  .openapi('Pledge');

const contributorPledgeSchema = pledgeSchema
  .extend({
    campaignName: z.string().openapi({ example: 'Clean Water Initiative' }),
    status: z.enum(['open', 'funded', 'claimed', 'failed']).openapi({ example: 'open' }),
    refundStatus: z.enum(['refunded', 'not_refunded']).openapi({ example: 'not_refunded' }),
  })
  .openapi('ContributorPledge');

const campaignEventSchema = z
  .object({
    id: z.number().int().openapi({ example: 1 }),
    campaignId: z.string().openapi({ example: '1' }),
    eventType: z
      .enum([
        'created',
        'pledged',
        'claimed',
        'refunded',
        'updated',
        'metadata_updated',
        'pledge_limit_reached',
        'archived',
        'restored',
      ])
      .openapi({ example: 'pledged' }),
    timestamp: unixTimestampSchema,
    actor: stellarAddressSchema.optional(),
    amount: z.number().positive().optional().openapi({ example: 50 }),
    metadata: z.record(z.string(), z.unknown()).optional(),
    blockchainMetadata: z
      .object({
        txHash: z.string().optional(),
        ledgerNumber: z.number().int().optional(),
        ledgerCloseTime: z.number().int().optional(),
        eventIndex: z.number().int().optional(),
        contractId: z.string().optional(),
        source: z.enum(['local', 'soroban']).optional(),
      })
      .optional(),
  })
  .openapi('CampaignEvent');

const contributorSummarySchema = z
  .object({
    contributor: stellarAddressSchema,
    totalPledged: z.number().openapi({ example: 150 }),
    refundedAmount: z.number().openapi({ example: 0 }),
    isFullyRefunded: z.boolean().openapi({ example: false }),
  })
  .openapi('ContributorSummary');

const openIssueSchema = z
  .object({
    id: z.string().openapi({ example: 'SGV-1' }),
    title: z.string().openapi({ example: 'Implement Freighter-signed pledge transactions' }),
    labels: z.array(z.string()).openapi({ example: ['enhancement', 'soroban'] }),
    summary: z
      .string()
      .openapi({ example: 'Replace mock API pledges with wallet-signed Soroban transactions.' }),
    complexity: z.enum(['Trivial', 'Medium', 'High']).openapi({ example: 'High' }),
    points: z.number().int().openapi({ example: 200 }),
  })
  .openapi('OpenIssue');

// ---------------------------------------------------------------------------
// Request / response envelope schemas
// ---------------------------------------------------------------------------

const createCampaignRequestSchema = createCampaignPayloadSchema.openapi('CreateCampaignPayload');
const createPledgeRequestSchema = createPledgePayloadSchema.openapi('CreatePledgePayload');
const reconcilePledgeRequestSchema = reconcilePledgePayloadSchema.openapi('ReconcilePledgePayload');
const claimCampaignRequestSchema = claimCampaignPayloadSchema.openapi('ClaimCampaignPayload');
const refundRequestSchema = refundPayloadSchema.openapi('RefundPayload');

const campaignIdParamSchema = campaignIdSchema.openapi({
  param: { name: 'id', in: 'path', required: true },
  example: '1',
});

const contributorAddressParamSchema = stellarAddressSchema.openapi({
  param: { name: 'address', in: 'path', required: true },
  example: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
});

const campaignListResponseSchema = z
  .object({
    data: z.array(campaignSchema),
    pagination: paginationSchema,
    requestId: z.string().openapi({
      description: 'Correlation ID also returned in the X-Request-Id response header.',
      example: 'req-123',
    }),
  })
  .openapi('CampaignListResponse');

const pledgeListResponseSchema = z
  .object({
    data: z.array(pledgeSchema),
    pagination: paginationSchema,
  })
  .openapi('PledgeListResponse');

const contributorPledgeListResponseSchema = z
  .object({
    data: z.array(contributorPledgeSchema),
    pagination: paginationSchema,
  })
  .openapi('ContributorPledgeListResponse');

const campaignDetailResponseSchema = z
  .object({
    data: campaignSchema,
    requestId: z.string().optional().openapi({
      description: 'Correlation ID also returned in the X-Request-Id response header.',
      example: 'req-123',
    }),
  })
  .openapi('CampaignDetailResponse');

const campaignAnalyticsSchema = z
  .object({
    campaignId: z.string().openapi({ description: 'Campaign ID.', example: '1' }),
    fundingGap: z.number().openapi({
      description: 'Amount still needed to reach the target (never negative).',
      example: 750,
    }),
    status: z.enum(['open', 'funded', 'claimed', 'failed']).openapi({ example: 'open' }),
    percentFunded: z
      .number()
      .openapi({ description: 'Pledged amount as a % of target.', example: 25 }),
    pledgeCount: z
      .number()
      .int()
      .openapi({ description: 'Active (non-refunded) pledge count.', example: 3 }),
    contributorCount: z.number().int().openapi({
      description: 'Distinct contributors who still have funds in the campaign.',
      example: 2,
    }),
  })
  .openapi('CampaignAnalytics');

const campaignAnalyticsListResponseSchema = z
  .object({
    data: z.array(campaignAnalyticsSchema),
    pagination: analyticsPaginationSchema,
    requestId: z.string().openapi({
      description: 'Correlation ID also returned in the X-Request-Id response header.',
      example: 'req-123',
    }),
  })
  .openapi('CampaignAnalyticsListResponse');

const campaignAnalyticsResponseSchema = z
  .object({ data: campaignAnalyticsSchema })
  .openapi('CampaignAnalyticsResponse');

const campaignHistoryResponseSchema = z
  .object({
    data: z.array(campaignEventSchema),
    total: z.number().int(),
    page: z.number().int(),
    pageSize: z.number().int(),
    hasMore: z.boolean(),
  })
  .openapi('CampaignHistoryResponse');

const healthResponseSchema = z
  .object({
    service: z.string(),
    status: z.enum(['ok', 'degraded']),
    timestamp: z.string().datetime(),
    uptimeSeconds: z.number(),
    database: z.object({
      reachable: z.boolean(),
      error: z.string().optional(),
    }),
    indexer: z.object({
      lastSuccessfulPollTime: z.number().nullable(),
      lastKnownLedger: z.number(),
      isHealthy: z.boolean(),
      consecutiveFailures: z.number(),
      lagMs: z.number().nullable(),
    }),
    requestId: z.string().openapi({
      description: 'Per-request correlation ID, matching the X-Request-Id response header.',
      example: '6f1c2a4e-3b7d-4f0e-9a2c-1d5e8b9f0a12',
    }),
  })
  .openapi('HealthResponse');

const healthPaginationSchema = z
  .object({
    total: z.number().int().openapi({
      description: 'Total number of health components available.',
      example: 4,
    }),
    page: z.number().int().openapi({ description: 'Current page (1-based).', example: 1 }),
    limit: z.number().int().openapi({ description: 'Number of components per page.', example: 20 }),
    totalPages: z.number().int().openapi({ description: 'Total number of pages.', example: 1 }),
    hasPreviousPage: z.boolean().openapi({
      description: 'Whether a previous page exists for this paginated request.',
      example: false,
    }),
    hasNextPage: z.boolean().openapi({
      description: 'Whether a later page exists for this paginated request.',
      example: false,
    }),
  })
  .openapi('HealthPagination');

const deepHealthResponseSchema = z
  .object({
    overall: z.enum(['up', 'down']),
    timestamp: z.string().datetime(),
    uptimeSeconds: z.number(),
    components: z
      .object({
        db: z.object({ status: z.enum(['up', 'down']), details: z.string() }),
        soroban: z.object({ status: z.enum(['up', 'down']), details: z.string() }),
        contract: z.object({ status: z.enum(['up', 'down']), details: z.string() }),
        indexer: z.object({
          status: z.enum(['up', 'down']),
          details: z.object({
            lastSuccessfulPollTime: z.number().nullable(),
            lastKnownLedger: z.number(),
            isHealthy: z.boolean(),
            consecutiveFailures: z.number(),
            lagMs: z.number().nullable(),
          }),
        }),
      })
      .partial(),
    pagination: healthPaginationSchema,
    requestId: z.string().openapi({
      description: 'Per-request correlation ID, matching the X-Request-Id response header.',
      example: '6f1c2a4e-3b7d-4f0e-9a2c-1d5e8b9f0a12',
    }),
  })
  .openapi('DeepHealthResponse');

const configResponseSchema = z
  .object({
    data: z.object({
      allowedAssets: z.array(assetCodeSchema),
      soroban: z.object({
        enabled: z.boolean(),
        contractId: z.string().optional(),
        networkPassphrase: z.string(),
        rpcUrl: z.string().optional(),
      }),
      sorobanRpcUrl: z.string().optional(),
      contractId: z.string().optional(),
      networkPassphrase: z.string(),
      contractAmountDecimals: z.number().int(),
      walletIntegrationReady: z.boolean(),
      assetAddresses: z.record(z.string(), z.string()),
    }),
  })
  .openapi('ConfigResponse');

const statsResponseSchema = z
  .object({
    data: z.object({
      total_campaigns: z.number().int().openapi({ example: 10 }),
      open_campaigns: z.number().int().openapi({ example: 5 }),
      funded_campaigns: z.number().int().openapi({ example: 3 }),
      failed_campaigns: z.number().int().openapi({ example: 1 }),
      total_pledged_usdc: z.number().openapi({ example: 35000 }),
      total_pledged_xlm: z.number().openapi({ example: 15000 }),
      total_contributors: z.number().int().openapi({ example: 42 }),
      avg_funding_rate_pct: z.number().openapi({ example: 78.5 }),
      totalCampaigns: z.number().int().optional(),
      openCampaigns: z.number().int().optional(),
      fundedCampaigns: z.number().int().optional(),
      claimedCampaigns: z.number().int().optional(),
      failedCampaigns: z.number().int().optional(),
      totalPledgeVolume: z.number().optional(),
      uniqueContributors: z.number().int().optional(),
    }),
  })
  .openapi('StatsResponse');

const leaderboardEntrySchema = z
  .object({
    rank: z.number().int(),
    contributor: stellarAddressSchema,
    totalPledged: z.number(),
    campaignCount: z.number().int(),
    averagePledgeAmount: z.number(),
  })
  .openapi('LeaderboardEntry');

const leaderboardResponseSchema = z
  .object({
    data: z.array(leaderboardEntrySchema),
  })
  .openapi('LeaderboardResponse');

const openIssuesResponseSchema = z
  .object({
    data: z.array(openIssueSchema),
  })
  .openapi('OpenIssuesResponse');

const contributorSummaryResponseSchema = z
  .object({
    data: z.array(contributorSummarySchema),
  })
  .openapi('ContributorSummaryResponse');

const pledgeResponseSchema = z
  .object({
    data: campaignSchema,
  })
  .openapi('PledgeResponse');

const reconcileResponseSchema = z
  .object({
    data: z.object({
      campaign: campaignSchema,
      transactionHash: txHashSchema,
    }),
  })
  .openapi('ReconcileResponse');

const refundResponseSchema = z
  .object({
    data: z.object({
      ...campaignSchema.shape,
      refundedAmount: z.number().openapi({ example: 50 }),
    }),
  })
  .openapi('RefundResponse');

// ---------------------------------------------------------------------------
// Register schemas
// ---------------------------------------------------------------------------

const registeredSchemas = {
  Campaign: registry.register('Campaign', campaignSchema),
  CampaignProgress: registry.register('CampaignProgress', campaignProgressSchema),
  Pledge: registry.register('Pledge', pledgeSchema),
  ContributorPledge: registry.register('ContributorPledge', contributorPledgeSchema),
  CampaignEvent: registry.register('CampaignEvent', campaignEventSchema),
  ContributorSummary: registry.register('ContributorSummary', contributorSummarySchema),
  OpenIssue: registry.register('OpenIssue', openIssueSchema),
  ApiError: registry.register('ApiError', apiErrorSchema),
  CreateCampaignPayload: registry.register('CreateCampaignPayload', createCampaignRequestSchema),
  CreatePledgePayload: registry.register('CreatePledgePayload', createPledgeRequestSchema),
  ReconcilePledgePayload: registry.register('ReconcilePledgePayload', reconcilePledgeRequestSchema),
  ClaimCampaignPayload: registry.register('ClaimCampaignPayload', claimCampaignRequestSchema),
  RefundPayload: registry.register('RefundPayload', refundRequestSchema),
  CampaignListResponse: registry.register('CampaignListResponse', campaignListResponseSchema),
  CampaignDetailResponse: registry.register('CampaignDetailResponse', campaignDetailResponseSchema),
  CampaignAnalyticsResponse: registry.register(
    'CampaignAnalyticsResponse',
    campaignAnalyticsResponseSchema,
  ),
  CampaignAnalyticsListResponse: registry.register(
    'CampaignAnalyticsListResponse',
    campaignAnalyticsListResponseSchema,
  ),
  PledgeListResponse: registry.register('PledgeListResponse', pledgeListResponseSchema),
  ContributorPledgeListResponse: registry.register(
    'ContributorPledgeListResponse',
    contributorPledgeListResponseSchema,
  ),
  PledgeResponse: registry.register('PledgeResponse', pledgeResponseSchema),
  ReconcileResponse: registry.register('ReconcileResponse', reconcileResponseSchema),
  RefundResponse: registry.register('RefundResponse', refundResponseSchema),
  ContributorSummaryResponse: registry.register(
    'ContributorSummaryResponse',
    contributorSummaryResponseSchema,
  ),
  CampaignHistoryResponse: registry.register(
    'CampaignHistoryResponse',
    campaignHistoryResponseSchema,
  ),
  HealthResponse: registry.register('HealthResponse', healthResponseSchema),
  HealthPagination: registry.register('HealthPagination', healthPaginationSchema),
  DeepHealthResponse: registry.register('DeepHealthResponse', deepHealthResponseSchema),
  ConfigResponse: registry.register('ConfigResponse', configResponseSchema),
  StatsResponse: registry.register('StatsResponse', statsResponseSchema),
  LeaderboardResponse: registry.register('LeaderboardResponse', leaderboardResponseSchema),
  OpenIssuesResponse: registry.register('OpenIssuesResponse', openIssuesResponseSchema),
};

// ---------------------------------------------------------------------------
// Register paths
// ---------------------------------------------------------------------------

const notFoundResponse = {
  description: 'Resource not found',
  content: { 'application/json': { schema: registeredSchemas.ApiError } },
};

const validationErrorResponse = {
  description: 'Validation error',
  content: { 'application/json': { schema: registeredSchemas.ApiError } },
};

const payloadTooLargeResponse = {
  description: 'Request body exceeds the 64KB maximum limit',
  content: { 'application/json': { schema: registeredSchemas.ApiError } },
};

const rateLimitedResponse = {
  description: 'Rate limit exceeded (RATE_LIMITED)',
  content: { 'application/json': { schema: registeredSchemas.ApiError } },
};

const internalServerErrorResponse = {
  description:
    'Unexpected server failure (INTERNAL_SERVER_ERROR). Internal details are logged and are not returned.',
  content: { 'application/json': { schema: registeredSchemas.ApiError } },
};

registry.registerPath({
  method: 'get',
  path: '/api/health',
  tags: ['Health'],
  summary: 'Basic health check',
  security: [],
  responses: {
    200: {
      description: 'Service is healthy',
      content: { 'application/json': { schema: registeredSchemas.HealthResponse } },
    },
    503: {
      description: 'Service is degraded',
      content: { 'application/json': { schema: registeredSchemas.HealthResponse } },
    },
    500: internalServerErrorResponse,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/health/deep',
  tags: ['Health'],
  summary: 'Deep health check',
  description:
    'Checks database, Soroban RPC, and contract configuration health. The `components` ' +
    'collection is paginated deterministically in a fixed order (db, soroban, contract, ' +
    'indexer): page defaults to 1 and limit defaults to 20 when omitted, both must be ' +
    'integers, and limit is capped at 100. Out-of-range values are rejected with 400 rather ' +
    'than clamped. The response includes total, totalPages, hasPreviousPage, and hasNextPage ' +
    'under `pagination` so callers can navigate without guessing where the collection ends. ' +
    'Because the default limit exceeds the number of components, omitting both parameters ' +
    'returns every component exactly as before.',
  security: [],
  request: {
    query: z.object({
      page: z.coerce.number().int().min(1).optional().openapi({
        description: '1-based page number (default 1).',
      }),
      limit: z.coerce.number().int().min(1).max(100).optional().openapi({
        description: 'Components per page, 1 to 100 (default 20).',
      }),
    }),
  },
  responses: {
    200: {
      description: 'All components are healthy',
      content: { 'application/json': { schema: registeredSchemas.DeepHealthResponse } },
    },
    503: {
      description: 'One or more components are unhealthy',
      content: { 'application/json': { schema: registeredSchemas.DeepHealthResponse } },
    },
    400: validationErrorResponse,
    500: internalServerErrorResponse,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/campaigns',
  tags: ['Campaigns'],
  summary: 'List campaigns',
  description:
    'List campaigns with optional filtering, sorting, and pagination. Omit both page and limit to return the full filtered set; when paginating, provide both and use a limit from 1 to 100.',
  request: {
    query: z.object({
      page: z.coerce.number().int().min(1).optional().openapi({
        description: '1-based page number. Requires limit; omit page and limit for all results.',
      }),
      limit: z.coerce.number().int().min(1).max(100).optional().openapi({
        description:
          'Items per page, from 1 to 100. Requires page; omit page and limit for all results.',
      }),
      q: z.string().optional().openapi({ description: 'Search query (title, creator, or id).' }),
      search: z.string().optional().openapi({ description: 'Alias for q.' }),
      asset: z.string().optional().openapi({ description: 'Comma-separated list of asset codes.' }),
      status: z.enum(['open', 'funded', 'claimed', 'failed']).optional(),
      sort: z.enum(['createdAt', 'deadline', 'pledgedAmount', 'targetAmount', 'percentFunded']).optional(),
      sortBy: z
        .enum(['createdAt', 'deadline', 'pledgedAmount', 'targetAmount', 'percentFunded'])
        .optional()
        .openapi({ description: "Alias for 'sort'." }),
      order: z.enum(['asc', 'desc']).optional(),
      includeDeleted: z.enum(['true', 'false']).optional().openapi({
        description: "Include archived (soft-deleted) campaigns. Alias: 'include_archived'.",
      }),
      include_archived: z
        .enum(['true', 'false'])
        .optional()
        .openapi({ description: "Alias for 'includeDeleted'." }),
      createdAfter: z
        .string()
        .datetime()
        .optional()
        .openapi({ description: 'ISO 8601 timestamp.' }),
      createdBefore: z
        .string()
        .datetime()
        .optional()
        .openapi({ description: 'ISO 8601 timestamp.' }),
    }),
  },
  responses: {
    200: {
      description: 'Paginated list of campaigns',
      content: { 'application/json': { schema: registeredSchemas.CampaignListResponse } },
    },
    400: validationErrorResponse,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/campaigns',
  tags: ['Campaigns'],
  summary: 'Create a campaign',
  request: {
    body: {
      content: { 'application/json': { schema: registeredSchemas.CreateCampaignPayload } },
      description: 'Campaign creation payload',
    },
  },
  responses: {
    201: {
      description: 'Campaign created',
      content: { 'application/json': { schema: registeredSchemas.CampaignDetailResponse } },
    },
    400: validationErrorResponse,
    413: payloadTooLargeResponse,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/campaigns/{id}',
  tags: ['Campaigns'],
  summary: 'Get campaign details',
  description:
    'Returns one campaign with its progress and a bounded, newest-first pledge preview. ' +
    'The id must be a canonical positive integer. This read model accepts no query ' +
    'parameters and no request body: any supplied query key or non-empty body is ' +
    'rejected with a 400 VALIDATION_ERROR rather than silently ignored. ' +
    'Boundary behavior: a well-formed id that does not exist returns ' +
    '404 NOT_FOUND. The deadline boundary is strict: the campaign remains ' +
    'open/funded with canPledge true through the exact deadline instant and ' +
    'transitions to failed (or funded/claimed once the goal is met) with ' +
    'canPledge false on the first instant after it. Before ' +
    'responding, the stored pledged total is reconciled against the pledges ' +
    'table so derived status, pledgedAmount, and the pledge preview agree; ' +
    'transient storage locks are retried a bounded number of times before a ' +
    'clear 500 stop.',
  request: { params: z.object({ id: campaignIdParamSchema }) },
  responses: {
    200: {
      description: 'Campaign details',
      content: { 'application/json': { schema: registeredSchemas.CampaignDetailResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/campaigns/{id}',
  tags: ['Campaigns'],
  summary: 'Archive (soft-delete) a campaign',
  description:
    'Sets the archivedAt/deletedAt timestamp on a campaign. Archived campaigns are excluded ' +
    'from the default campaign list but their pledges and history are preserved. Use POST ' +
    '/api/campaigns/{id}/restore to un-archive.',
  request: { params: z.object({ id: campaignIdParamSchema }) },
  responses: {
    200: {
      description: 'Campaign archived',
      content: { 'application/json': { schema: registeredSchemas.CampaignDetailResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
    409: { description: 'Campaign is already archived' },
    429: { description: 'Rate limit exceeded' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/campaigns/{id}/restore',
  tags: ['Campaigns'],
  summary: 'Restore an archived campaign',
  description: 'Clears the archivedAt/deletedAt timestamp, making the campaign active again.',
  request: { params: z.object({ id: campaignIdParamSchema }) },
  responses: {
    200: {
      description: 'Campaign restored',
      content: { 'application/json': { schema: registeredSchemas.CampaignDetailResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
    409: { description: 'Campaign is not archived' },
    429: { description: 'Rate limit exceeded' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/campaigns/{id}/pledges',
  tags: ['Pledges'],
  summary: 'List campaign pledges',
  description:
    'Returns pledges newest-first. Pagination is deterministic: page defaults to 1 and limit ' +
    'defaults to 10 when omitted, both must be integers, and limit is capped at 100. ' +
    'Out-of-range values are rejected with 400 rather than clamped. The response includes ' +
    'total, totalPages, hasPreviousPage, and hasNextPage so callers can navigate without ' +
    'guessing where the collection ends. Errors use the ApiError envelope with stable codes: ' +
    'VALIDATION_ERROR, NOT_FOUND, RATE_LIMITED, and INTERNAL_SERVER_ERROR.',
  request: {
    params: z.object({ id: campaignIdParamSchema }),
    query: z.object({
      page: z.coerce.number().int().min(1).optional().openapi({
        description: '1-based page number (default 1).',
      }),
      limit: z.coerce.number().int().min(1).max(100).optional().openapi({
        description: 'Items per page, 1 to 100 (default 10).',
      }),
    }),
  },
  responses: {
    200: {
      description: 'Paginated list of pledges',
      content: { 'application/json': { schema: registeredSchemas.PledgeListResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
    500: internalServerErrorResponse,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/campaigns/{id}/pledges',
  tags: ['Pledges'],
  summary: 'Create a pledge',
  description:
    'Creates a pledge for a campaign. Send an Idempotency-Key header to make the request safe to retry: repeating the same request with the same key replays the original response (X-Idempotency-Cache: HIT) and records no second pledge. The key is scoped to the API key, campaign and contributor, and a response is replayable for 24 hours. Only successful responses are stored, so a failed request can be retried with the same key. Reusing a key with a different request body returns 422 IDEMPOTENCY_KEY_REUSED. An identical request that arrives while the first is still being processed waits for it, and returns 409 IDEMPOTENCY_REQUEST_IN_PROGRESS if the first does not finish within 10 seconds. Without a shared cache (Redis), stored keys are held in memory and are lost when the server restarts. Errors use the ApiError envelope with stable codes: VALIDATION_ERROR, NOT_FOUND, INVALID_ASSET, INVALID_CAMPAIGN_STATE, MAX_PER_CONTRIBUTOR_EXCEEDED, CAMPAIGN_FUNDING_CAP_EXCEEDED, IDEMPOTENCY_REQUEST_IN_PROGRESS, IDEMPOTENCY_KEY_REUSED, RATE_LIMITED, and INTERNAL_SERVER_ERROR. Unexpected failures are logged without exposing internal details.',
  request: {
    params: z.object({ id: campaignIdParamSchema }),
    body: {
      content: { 'application/json': { schema: registeredSchemas.CreatePledgePayload } },
      description: 'Pledge creation payload',
    },
  },
  responses: {
    201: {
      description: 'Pledge recorded',
      content: { 'application/json': { schema: registeredSchemas.PledgeResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
    409: {
      description:
        'An identical request with this Idempotency-Key is still being processed (IDEMPOTENCY_REQUEST_IN_PROGRESS). Retry shortly.',
      content: { 'application/json': { schema: registeredSchemas.ApiError } },
    },
    413: payloadTooLargeResponse,
    422: {
      description:
        'The Idempotency-Key was already used with a different request body (IDEMPOTENCY_KEY_REUSED).',
      content: { 'application/json': { schema: registeredSchemas.ApiError } },
    },
    429: rateLimitedResponse,
    500: internalServerErrorResponse,
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/campaigns/{id}/pledges/reconcile',
  tags: ['Pledges'],
  summary: 'Reconcile an on-chain pledge',
  description: 'Records a pledge that was already executed on-chain using its transaction hash.',
  request: {
    params: z.object({ id: campaignIdParamSchema }),
    body: {
      content: { 'application/json': { schema: registeredSchemas.ReconcilePledgePayload } },
      description: 'Reconciliation payload',
    },
  },
  responses: {
    201: {
      description: 'Pledge reconciled',
      content: { 'application/json': { schema: registeredSchemas.ReconcileResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
    413: payloadTooLargeResponse,
    429: { description: 'Rate limit exceeded' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/campaigns/{id}/claim',
  tags: ['Campaigns'],
  summary: 'Claim a campaign',
  description:
    'Claims funds for a successfully funded campaign after the deadline. ' +
    'Boundary behavior: the campaign must be funded (pledgedAmount >= targetAmount) ' +
    'and the deadline must be strictly in the past — a campaign funded exactly ' +
    'at its deadline is not claimable at that instant and becomes claimable one ' +
    'millisecond later. Only the campaign creator may claim, and a campaign can ' +
    'be claimed exactly once: a repeated or concurrent claim is refused with ' +
    '409 CAMPAIGN_ALREADY_CLAIMED and records no second claim event.',
  request: {
    params: z.object({ id: campaignIdParamSchema }),
    body: {
      content: { 'application/json': { schema: registeredSchemas.ClaimCampaignPayload } },
      description: 'Claim payload',
    },
  },
  responses: {
    200: {
      description: 'Campaign claimed',
      content: { 'application/json': { schema: registeredSchemas.CampaignDetailResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
    409: { description: 'Campaign is already claimed (CAMPAIGN_ALREADY_CLAIMED)' },
    413: payloadTooLargeResponse,
    429: { description: 'Rate limit exceeded' },
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/campaigns/{id}/refund',
  tags: ['Pledges'],
  summary: 'Refund a contributor',
  description:
    'Refunds a contributor for a failed campaign after verifying the on-chain transaction.',
  request: {
    params: z.object({ id: campaignIdParamSchema }),
    body: {
      content: { 'application/json': { schema: registeredSchemas.RefundPayload } },
      description: 'Refund payload',
    },
  },
  responses: {
    200: {
      description: 'Refund processed',
      content: { 'application/json': { schema: registeredSchemas.RefundResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
    413: payloadTooLargeResponse,
    429: { description: 'Rate limit exceeded' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/campaigns/{id}/analytics',
  tags: ['Campaigns'],
  summary: 'Get campaign analytics',
  description:
    'Read-only analytics for one campaign. The path id must be a canonical positive integer ' +
    '(no leading zeros, signs, or decimals). Pagination is deterministic: page defaults to 1 ' +
    'and limit defaults to 10 when omitted, both must be integers, and limit is capped at 100. ' +
    'Out-of-range values are rejected with 400 rather than clamped. The response includes ' +
    'total, totalPages, hasPreviousPage, and hasNextPage so callers can navigate without ' +
    'guessing where the collection ends. Missing campaigns return 404.',
  request: {
    params: z.object({ id: campaignIdParamSchema }),
    query: z.object({
      page: z.coerce.number().int().min(1).optional().openapi({
        description: '1-based page number (default 1).',
      }),
      limit: z.coerce.number().int().min(1).max(100).optional().openapi({
        description: 'Items per page, 1 to 100 (default 10).',
      }),
    }),
  },
  responses: {
    200: {
      description: 'Paginated campaign analytics',
      content: {
        'application/json': { schema: registeredSchemas.CampaignAnalyticsListResponse },
      },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/campaigns/{id}/contributors',
  tags: ['Campaigns'],
  summary: 'Get campaign contributor summary',
  request: { params: z.object({ id: campaignIdParamSchema }) },
  responses: {
    200: {
      description: 'Contributor summary',
      content: { 'application/json': { schema: registeredSchemas.ContributorSummaryResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/campaigns/{id}/history',
  tags: ['Campaigns'],
  summary: 'Get campaign event history',
  request: {
    params: z.object({ id: campaignIdParamSchema }),
    query: z.object({
      page: z.coerce.number().int().min(1).optional().openapi({
        description: '1-based page number (default 1).',
      }),
      pageSize: z.coerce.number().int().min(1).max(100).optional().openapi({
        description: 'Items per page, 1 to 100 (default 10).',
      }),
    }),
  },
  responses: {
    200: {
      description: 'Campaign event history',
      content: { 'application/json': { schema: registeredSchemas.CampaignHistoryResponse } },
    },
    400: validationErrorResponse,
    404: notFoundResponse,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/contributors/{address}/pledges',
  tags: ['Contributors'],
  summary: 'List pledges by contributor',
  description:
    'Returns all pledges made by a contributor address across all campaigns. ' +
    'Unknown addresses return an empty array. Refunded pledges include the refundedAt timestamp. ' +
    'Pagination uses the same defaults and bounds as the campaign pledge list: page defaults to ' +
    '1, limit defaults to 10 and is capped at 100, and out-of-range values are rejected with 400.',
  request: {
    params: z.object({ address: contributorAddressParamSchema }),
    query: z.object({
      page: z.coerce.number().int().min(1).optional().openapi({
        description: '1-based page number (default 1).',
      }),
      limit: z.coerce.number().int().min(1).max(100).optional().openapi({
        description: 'Items per page, 1 to 100 (default 10).',
      }),
    }),
  },
  responses: {
    200: {
      description: 'Paginated list of contributor pledges',
      content: { 'application/json': { schema: registeredSchemas.ContributorPledgeListResponse } },
    },
    400: validationErrorResponse,
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/open-issues',
  tags: ['Misc'],
  summary: 'List open issues',
  security: [],
  responses: {
    200: {
      description: 'List of open development issues',
      content: { 'application/json': { schema: registeredSchemas.OpenIssuesResponse } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/config',
  tags: ['Misc'],
  summary: 'Get runtime configuration',
  security: [],
  responses: {
    200: {
      description: 'Runtime configuration',
      content: { 'application/json': { schema: registeredSchemas.ConfigResponse } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/stats',
  tags: ['Misc'],
  summary: 'Get global statistics',
  security: [],
  responses: {
    200: {
      description: 'Global campaign and pledge statistics',
      content: { 'application/json': { schema: registeredSchemas.StatsResponse } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/docs',
  tags: ['Docs'],
  summary: 'Open Swagger UI',
  description: 'Development-only interactive documentation for this API.',
  security: [],
  responses: {
    200: {
      description: 'Swagger UI HTML',
      content: { 'text/html': { schema: { type: 'string' } } },
    },
    404: { description: 'Swagger UI is disabled in production' },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/openapi.json',
  tags: ['Docs'],
  summary: 'Get the OpenAPI specification',
  description: 'Returns the machine-readable OpenAPI 3.1 specification for this API.',
  security: [],
  responses: {
    200: {
      description: 'OpenAPI JSON spec',
      content: { 'application/json': { schema: z.object({}).passthrough() } },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/leaderboard',
  tags: ['Misc'],
  summary: 'Get contributor leaderboard',
  security: [],
  request: {
    query: z.object({
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .openapi({ description: 'Number of top contributors to return.', example: 10 }),
    }),
  },
  responses: {
    200: {
      description: 'Leaderboard',
      content: { 'application/json': { schema: registeredSchemas.LeaderboardResponse } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: registeredSchemas.ApiError } },
    },
  },
});

// ---------------------------------------------------------------------------
// Spec generation
// ---------------------------------------------------------------------------

export function generateOpenApiDocument() {
  const generator = new OpenApiGeneratorV31(registry.definitions);
  return generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Stellar Goal Vault API',
      description: 'Machine-readable OpenAPI specification for the Stellar Goal Vault backend.',
      version: '1.0.0',
    },
    servers: [
      { url: `http://localhost:${config.port}`, description: 'Local development server' },
      { url: '/', description: 'Relative server URL' },
    ],
    security: [{ [bearerAuth.name]: [] }],
  });
}

export const openApiPathCount = registry.definitions.filter((d) => d.type === 'route').length;
