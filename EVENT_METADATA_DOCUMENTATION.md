# Event Metadata Support for Soroban Sync

## Overview

The event system now supports blockchain metadata fields to prepare for future Soroban synchronization. This allows events to store transaction hashes, ledger information, and other blockchain-specific data while maintaining backward compatibility with existing local event flows.

## Blockchain Metadata Fields

### BlockchainMetadata Interface

```typescript
interface BlockchainMetadata {
  txHash?: string;           // Transaction hash from Soroban
  ledgerNumber?: number;     // Ledger number where the event occurred
  ledgerCloseTime?: number;  // Timestamp when the ledger was closed
  eventIndex?: number;       // Index of the event within the ledger
  contractId?: string;       // Smart contract ID that emitted the event
  source?: 'local' | 'soroban'; // Source of the event
}
```

### Field Descriptions

- **txHash**: The unique transaction hash from the Stellar/Soroban network. Used for deduplication and linking events to on-chain transactions.
- **ledgerNumber**: The ledger sequence number where the transaction was included. Useful for ordering and querying events by blockchain time.
- **ledgerCloseTime**: Unix timestamp when the ledger was closed. Provides precise blockchain timing.
- **eventIndex**: The position of this event within the ledger. Combined with ledgerNumber, provides unique event identification.
- **contractId**: The Soroban smart contract that emitted this event. Helps filter events by contract.
- **source**: Indicates whether the event originated locally ('local') or from blockchain sync ('soroban').

### Campaign Creation and Pledge Event Topics and Payload

#### Campaign Creation Event (`CampaignCreated`)
- **Topics**: `[symbol_short!("Goal"), symbol_short!("Create")]`
- **Payload**:
  - `campaign_id` (`u64`): ID of the newly created campaign
  - `creator` (`Address`): Address of the campaign creator
  - `token` (`Address`): First accepted token address
  - `target_amount` (`i128`): Funding target in stroops
  - `deadline` (`u64`): Expiration timestamp in seconds
  - `metadata` (`String`): Campaign metadata / URI

#### Minimum Contribution Configuration Event (`MinContributionConfiguredEvent`)
- **Topics**: `[symbol_short!("Goal"), symbol_short!("MinConf")]`
- **Payload**:
  - `admin` (`Address`): Admin that configured the floor
  - `min_contribution` (`i128`): Committed minimum contribution in stroops
  - `contract_version` (`String`): Contract version that committed the value
  - `configured_at` (`u64`): Ledger timestamp when the floor was committed
- **Ordering**: emitted by `initialize` after the floor is stored and after the
  `Campaign Initialized` (`"Init"`) event; rejected pledges emit nothing.

#### Campaign Pledge Structured Event (`CampaignPledgedEvent`)
- **Topics**: `[symbol_short!("Goal"), symbol_short!("Pledged")]`
- **Payload**:
  - `campaign_id` (`u64`): Campaign ID receiving the pledge
  - `contributor` (`Address`): Contributor address
  - `token` (`Address`): Token contract address contributed
  - `amount` (`i128`): Amount pledged in this transaction (stroops)
  - `total_pledged` (`i128`): Campaign's total pledged amount after this pledge
  - `contributor_count` (`u32`): Campaign's unique contributor count after this pledge
  - `token_balance` (`i128`): Campaign's token balance after this pledge
  - `contributor_total` (`i128`): Contributor's total pledged amount for this token
  - `pledged_at` (`u64`): Ledger timestamp when pledge was recorded
- **Ordering**: each committed `contribute` call publishes the legacy
  `("Goal", "Pledge")` mirror first, then this canonical
  `("Goal", "Pledged")` event, only after all validation, the token transfer,
  and storage writes succeed. Rejected calls publish nothing.
- **Committed-state agreement**: after the call, `total_pledged` equals the
  campaign's `pledged_amount` and the sum of per-token balances,
  `token_balance` equals the campaign's stored balance for `token`, and
  `contributor_total` equals the stored contribution record for
  `(campaign_id, contributor, token)`.
- **Replay**: apply only the canonical `Pledged` event so each committed change
  is reconstructed once, ordered by ledger/event position. Do not deduplicate on
  `campaign_id` + `contributor` + `pledged_at`: multiple committed pledges can
  share a ledger timestamp. Use transaction hash + event index (or ledger +
  event index).

## Database Schema Changes

The `campaign_events` table now includes a `blockchain_metadata` column:

```sql
ALTER TABLE campaign_events ADD COLUMN blockchain_metadata TEXT;

-- Indexes for efficient querying
CREATE INDEX idx_campaign_events_tx_hash ON campaign_events(json_extract(blockchain_metadata, '$.txHash'));
CREATE INDEX idx_campaign_events_ledger ON campaign_events(json_extract(blockchain_metadata, '$.ledgerNumber'));
```

## API Response Changes

Event objects in API responses now include the optional `blockchainMetadata` field:

```json
{
  "id": 123,
  "campaignId": "1",
  "eventType": "pledged",
  "timestamp": 1640995200,
  "actor": "GXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
  "amount": 100.0,
  "metadata": {
    "newTotalPledged": 500.0
  },
  "blockchainMetadata": {
    "txHash": "abc123...",
    "ledgerNumber": 12345,
    "ledgerCloseTime": 1640995200,
    "eventIndex": 2,
    "contractId": "CXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX",
    "source": "soroban"
  }
}
```

## Event Sources

### Contract Event Emission Guarantees

- **`CampaignCreated`**: Emitted once per successful `create_campaign` invocation after all parameter validation and initial storage state are committed. Topic: `("Goal", "Create")`.
- **`CampaignPledgedEvent`**: Emitted once per successful `contribute` call after token transfer and state modifications (campaign total, contributor count, token balance, contributor pledge balance) are successfully persisted. Topic: `("Goal", "Pledged")`.
- **Atomic Rollback Guarantee**: If any validation, auth check, or token transfer reverts, the Soroban transaction aborts and no events are emitted to the ledger.

### Local Events
Events created by local API operations (create campaign, add pledge, etc.) are marked with `source: 'local'` and contain no blockchain-specific fields until the operations are synchronized to the blockchain.

### Soroban Events
Events synchronized from the Soroban network contain full blockchain metadata including transaction hashes, ledger information, and contract details.

## Backward Compatibility & Stability Contract

- Existing events without blockchain metadata continue to work normally.
- Legacy `CampaignPledged` (`"Goal"`, `"Pledge"`) continues to be emitted alongside `CampaignPledgedEvent` (`"Goal"`, `"Pledged"`) for backward compatibility with legacy consumers.
- The `blockchainMetadata` field is optional in all interfaces.
- Local event flows remain unchanged.
- API responses include the new field only when metadata is available.

## Off-Chain Indexing & Query Functions

Indexers can listen to topic `("Goal", "Pledged")` and parse `CampaignPledgedEvent` directly to reconstruct cumulative campaign pledge balances and contributor totals without executing auxiliary smart contract queries.

Additional helper functions are available for querying events by blockchain metadata:

```typescript
// Get event by transaction hash
getEventByTxHash(txHash: string): CampaignEvent | undefined

// Get all events from a specific ledger
getEventsByLedger(ledgerNumber: number): CampaignEvent[]

// Get events by source (local vs soroban)
getEventsBySource(source: 'local' | 'soroban'): CampaignEvent[]
```

## Event Deduplication

The event indexer now uses improved deduplication logic:

1. **Primary**: Transaction hash (if available)
2. **Fallback**: Ledger number + event index combination

This prevents duplicate events when synchronizing from the blockchain while allowing local events to coexist.

## Migration Notes

- The database migration automatically adds the new column to existing tables
- Existing events will have `blockchain_metadata` as `NULL`
- No data migration is required for existing events
- The system gracefully handles both old and new event formats

## Future Enhancements

This metadata structure prepares the system for:

- Real-time blockchain event synchronization
- Cross-chain event correlation
- Advanced event filtering and querying
- Blockchain transaction verification
- Event replay and audit capabilities