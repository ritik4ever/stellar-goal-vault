#![no_std]
#![allow(deprecated)]
#![allow(clippy::too_many_arguments)]
#![allow(clippy::len_zero)]

use soroban_sdk::{
    contract, contractimpl, contracttype, symbol_short, token::Client as TokenClient, Address, Env,
    String, Vec,
};

const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Default minimum contribution in stroops (100). Overridable via initialize().
const MIN_CONTRIBUTION: i128 = 100;

/// Maximum number of distinct tokens a campaign can accept.
/// This prevents unbounded Vec storage growth attacks where an adversary
/// creates a campaign with thousands of token addresses, inflating the
/// ledger entry size and forcing other validators to pay higher fees for
/// processing oversized entries. A limit of 10 is sufficient for realistic
/// multi-token donation campaigns while keeping storage costs predictable.
const MAX_ACCEPTED_TOKENS: u32 = 10;

/// Maximum length of the campaign metadata string (in bytes). Stored verbatim
/// in the [`Campaign`] record, so an unbounded value would inflate the ledger
/// entry in the same way oversized `accepted_tokens` would (see
/// [`MAX_ACCEPTED_TOKENS`]). This also keeps the contract boundary aligned
/// with the backend API, which enforces the same cap on campaign descriptions
/// (see `backend/src/validation/schemas.ts`).
const MAX_METADATA_LEN: u32 = 500;

/// Keep campaign records alive while a state-changing operation is using them.
/// Persistent entries can be archived between polls, and a missing entry reads
/// as zero; refreshing the entries a contribution or settlement touches keeps
/// that window closed without making the rent horizon unbounded.
const CAMPAIGN_STORAGE_TTL_THRESHOLD: u32 = 1_000;
const CAMPAIGN_STORAGE_TTL_EXTEND_TO: u32 = 4_096;

/// Validates that `token` is an actual, callable token contract before the
/// campaign boundary persists it. Uses the `try_*` variant of the generated
/// client so a non-token address (or an arbitrary contract that does not
/// implement the token interface) produces a stable, deterministic panic at
/// creation time instead of a cryptic error at first pledge time (issue #895).
fn require_valid_token(env: &Env, token: &Address) {
    if TokenClient::new(env, token).try_decimals().is_err() {
        panic!("accepted_tokens must contain valid token contract addresses");
    }
}

/// Boundary check for the user-supplied metadata string (issue #895).
///
/// Rejects unbounded payloads that would inflate the [`Campaign`] ledger
/// entry — the same storage-growth class [`MAX_ACCEPTED_TOKENS`] guards
/// against. The cap matches the backend API's campaign description limit
/// (`backend/src/validation/schemas.ts`) so clients see consistent rules on
/// and off chain.
fn require_valid_metadata(metadata: &String) {
    if metadata.len() > MAX_METADATA_LEN {
        panic!("metadata must not exceed 500 bytes");
    }
}

/// Default platform fee in basis points (50 = 0.5%). Admin can override
/// via [`set_fee`]. Set to 0 to disable the fee mechanism entirely.
const DEFAULT_PLATFORM_FEE_BPS: i128 = 50;

/// Default grace period (seconds) after a campaign's deadline before the
/// creator may trigger an emergency withdrawal (30 days). The admin may only
/// shorten this window, never extend it.
const DEFAULT_EMERGENCY_GRACE_PERIOD_SECONDS: u64 = 30 * 24 * 60 * 60;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Campaign {
    pub creator: Address,
    pub accepted_tokens: Vec<Address>,
    pub target_amount: i128,
    pub pledged_amount: i128,
    pub deadline: u64,
    pub claimed: bool,
    pub canceled: bool,
    pub metadata: String,
    pub contributor_count: u32,
    pub created_at: u64,
    /// Co-creators who must approve the campaign before it goes live.
    /// Empty for single-creator campaigns (backward compatible).
    pub co_creators: Vec<Address>,
    /// Number of co-creator approvals required (M-of-N).
    /// 0 means no approval required (single-creator campaign).
    pub approval_threshold: u32,
}

#[contracttype]
pub enum DataKey {
    NextCampaignId,
    ContractVersion,
    DeploymentTimestamp,
    Campaign(u64),
    Contribution(u64, Address, Address), // (campaign_id, contributor, token)
    CampaignTokenBalance(u64, Address),  // (campaign_id, token)
    /// Maximum total contribution any single contributor may make to a
    /// campaign across all tokens. Absent (or zero) means no cap.
    ContributorCap(u64), // campaign_id → i128
    Admin,
    Paused,
    MinContribution,
    ExtensionRequest(u64),
    ExtensionVote(u64, Address),
    HasContributed(u64, Address), // (campaign_id, contributor)
    /// Tracks which (old_contract_id, campaign_id) pairs have already been migrated.
    MigratedId(Address, u64),
    /// Track contributor addresses for a campaign (used in refund_all).
    Contributors(u64),
    /// Platform fee in basis points (e.g. 50 = 0.5%). Defaults to
    /// [`DEFAULT_PLATFORM_FEE_BPS`] when absent. 0 disables the fee.
    PlatformFeeBps,
    /// Address that receives platform fees on campaign claims. When absent no
    /// fee is deducted regardless of [`PlatformFeeBps`].
    FeeRecipient,
    /// Grace period (seconds) after the campaign deadline before an emergency
    /// withdrawal is allowed. Defaults to 30 days; admin may only reduce it.
    EmergencyGracePeriod,
    /// Marks a campaign whose pledges were returned via `emergency_withdraw`.
    EmergencyWithdrawn(u64),
    /// Co-creators who must approve the campaign (multi-sig governance).
    CoCreators(u64), // campaign_id → Vec<Address>
    /// Approval threshold (M-of-N) for multi-sig campaigns.
    ApprovalThreshold(u64), // campaign_id → u32
    /// Number of approvals received for a campaign.
    CampaignApproval(u64), // campaign_id → u32
    /// Tracks whether a specific co-creator has approved.
    CampaignApprover(u64, Address), // (campaign_id, approver) → bool
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeployInfo {
    pub version: String,
    pub deployed_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignPledged {
    pub campaign_id: u64,
    pub contributor: Address,
    pub token: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignClaimed {
    pub campaign_id: u64,
    pub creator: Address,
    pub token: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignRefunded {
    pub campaign_id: u64,
    pub contributor: Address,
    pub token: Address,
    pub amount: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignCanceled {
    pub campaign_id: u64,
    pub creator: Address,
}

/// Emitted when the contract is initialized with admin and min contribution floor.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContractInitializedEvent {
    pub admin: Address,
    pub min_contribution: i128,
    pub contract_version: String,
}

/// Emitted when the minimum contribution floor is committed by `initialize`.
///
/// Published exactly once per successful initialization, after the
/// `MinContribution` entry has been written and after the legacy
/// `("Goal", "Init")` event. A consumer that only replays the event log can
/// therefore reconstruct the configured floor from the committed state without
/// additional contract reads, and reverted initializations emit nothing.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MinContributionConfiguredEvent {
    pub admin: Address,
    pub min_contribution: i128,
    pub contract_version: String,
    pub configured_at: u64,
}

/// Emitted when the contract pause status changes, with stable fields for off-chain indexers.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContractPausedEvent {
    pub admin: Address,
    pub paused: bool,
    pub contract_version: String,
}

/// Emitted when the platform fee basis points are updated by the admin.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PlatformFeeUpdatedEvent {
    pub admin: Address,
    pub old_fee_bps: i128,
    pub new_fee_bps: i128,
}

/// Emitted when the platform fee recipient address is updated by the admin.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeRecipientUpdatedEvent {
    pub admin: Address,
    pub old_recipient: Option<Address>,
    pub new_recipient: Address,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContractPaused {
    pub contract_version: String,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ContractUnpaused {
    pub contract_version: String,
}

/// Emitted when a campaign creator updates the campaign metadata (issue #185).
///
/// Published exactly once per successful `update_metadata` call, after the
/// campaign record has been written. `old_metadata` is the value that was
/// stored before the call and `new_metadata` is the value stored afterwards,
/// so replaying these events (starting from the creation event's metadata)
/// reproduces the committed metadata without additional reads (issue #1524).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MetadataUpdated {
    pub campaign_id: u64,
    pub creator: Address,
    pub old_metadata: String,
    pub new_metadata: String,
}

/// Stored when a contributor requests a deadline extension (issue #192).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExtensionRequest {
    pub new_deadline: u64,
    pub requested_by: Address,
    pub approval_count: u32,
}

/// Emitted when a deadline extension is requested (issue #192).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExtensionRequested {
    pub campaign_id: u64,
    pub requested_by: Address,
    pub new_deadline: u64,
}

/// Emitted for every committed approval of a pending deadline extension.
/// `approval_count` is the total after this vote, so consumers can rebuild the
/// tally from events alone.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExtensionApproved {
    pub campaign_id: u64,
    pub approver: Address,
    pub approval_count: u32,
}

/// Emitted once, when approvals reach a majority and the new deadline is
/// committed to the campaign. Deadline changes decide whether a campaign still
/// accepts contributions or can be claimed or refunded, so they must be
/// reconstructable from events.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DeadlineExtended {
    pub campaign_id: u64,
    pub old_deadline: u64,
    pub new_deadline: u64,
}

/// Emitted when a platform fee is deducted from a campaign claim.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FeeCollected {
    pub campaign_id: u64,
    pub token: Address,
    pub fee_amount: i128,
    pub fee_recipient: Address,
}

/// Emitted when a creator triggers an emergency withdrawal, returning a
/// token's pledges to its contributors (issue #531).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignEmergencyWithdrawn {
    pub campaign_id: u64,
    pub creator: Address,
    pub token: Address,
    pub amount: i128,
}

/// Emitted when a campaign is created (supports multi-sig co-creators).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignCreated {
    pub campaign_id: u64,
    pub creator: Address,
    pub co_creators: Vec<Address>,
    pub approval_threshold: u32,
    pub token: Address,
    pub target_amount: i128,
    pub deadline: u64,
    pub metadata: String,
}

/// Emitted when a campaign is created, with stable fields for off-chain
/// indexers. Mirrors [`CampaignCreated`] but exposes the full accepted-token
/// list and the per-contributor cap so indexers can reconstruct campaign
/// state without additional reads. Sensitive data (none exists here) is not
/// duplicated.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignCreatedEvent {
    pub campaign_id: u64,
    pub creator: Address,
    pub accepted_tokens: Vec<Address>,
    pub target_amount: i128,
    pub deadline: u64,
    pub metadata: String,
    pub max_per_contributor: i128,
    pub co_creators: Vec<Address>,
    pub approval_threshold: u32,
    pub created_at: u64,
}

/// Emitted when a pledge is made to a campaign, with stable fields for off-chain
/// indexers. Mirrors [`CampaignPledged`] but exposes campaign totals,
/// token balances, contributor counts, and timestamp so indexers can reconstruct
/// campaign and contributor pledge state without additional reads. Sensitive data
/// (none exists here) is not duplicated.
///
/// Published exactly once per committed `contribute` call, immediately after
/// `("Goal", "Pledge")` and only after all validations (including the
/// per-contributor cap check), token transfer, and storage writes succeed.
/// `contributor_total` is the contributor's cumulative total for `token`;
/// summing `amount` across accepted tokens in ledger order (against
/// `CampaignCreatedEvent.max_per_contributor`) reconstructs the contributor's
/// cross-token cumulative total exactly once. Rejected calls emit nothing.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignPledgedEvent {
    pub campaign_id: u64,
    pub contributor: Address,
    pub token: Address,
    pub amount: i128,
    pub total_pledged: i128,
    pub contributor_count: u32,
    pub token_balance: i128,
    pub contributor_total: i128,
    pub pledged_at: u64,
}

/// Emitted when a campaign receives its final required approval and goes live.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignApproved {
    pub campaign_id: u64,
    pub approver: Address,
    pub approval_count: u32,
    pub threshold: u32,
}

/// Emitted when a co-creator adds an approval (but threshold not yet met).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CampaignApprovalAdded {
    pub campaign_id: u64,
    pub approver: Address,
    pub approval_count: u32,
    pub threshold: u32,
}

#[contract]
pub struct StellarGoalVaultContract;

// Contract test suite. Compiled only for `cargo test`; excluded from release
// WASM builds because the `test` module is cfg(test)-gated.
#[cfg(test)]
mod test;

// Authorization coverage for the pledge path (issue #898): asserts the exact
// signer each privileged entry point requires, and that calls without it fail.
#[cfg(test)]
mod test_pledge_auth;

// Authorization coverage for the configuration path (issue #913): every admin
// setter must be driven by the stored admin's signature, and nobody else's.
#[cfg(test)]
mod test_admin_auth;

// Governance module for multi-sig campaign approval
mod governance;

// The crate is `#![no_std]` for WASM, but the test suite (e.g.
// `std::panic::catch_unwind` in `test.rs`) runs on the host and needs `std`.
#[cfg(test)]
extern crate std;

const MAX_CAMPAIGN_DURATION_SECONDS: u64 = 60 * 60 * 24 * 180;

#[contractimpl]
impl StellarGoalVaultContract {
    /// Sets the admin address and the minimum contribution floor (in stroops).
    /// Panics if already initialized or min_contribution is not positive.
    pub fn initialize(env: Env, admin: Address, min_contribution: i128) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic!("already initialized");
        }
        if min_contribution <= 0 {
            panic!("min_contribution must be positive");
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage()
            .instance()
            .set(&DataKey::MinContribution, &min_contribution);

        let version = String::from_str(&env, CONTRACT_VERSION);
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("Init")),
            ContractInitializedEvent {
                admin: admin.clone(),
                min_contribution,
                contract_version: version.clone(),
            },
        );
        // Structured event for the configured floor. Published after the
        // `MinContribution` write and after the legacy `Init` event so the
        // committed change is described exactly once, in order.
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("MinConf")),
            MinContributionConfiguredEvent {
                admin,
                min_contribution,
                contract_version: version,
                configured_at: env.ledger().timestamp(),
            },
        );
    }

    /// Returns the current minimum contribution threshold in stroops.
    /// Falls back to the compile-time default (100) if initialize() was not called.
    pub fn get_min_contribution(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::MinContribution)
            .unwrap_or(MIN_CONTRIBUTION)
    }

    /// Pauses or unpauses all state-mutating entry points. Admin only.
    pub fn set_paused(env: Env, caller: Address, paused: bool) {
        require_admin(&env, &caller);
        env.storage().instance().set(&DataKey::Paused, &paused);
        let version = String::from_str(&env, CONTRACT_VERSION);
        if paused {
            env.events().publish(
                (symbol_short!("Goal"), symbol_short!("Pause")),
                ContractPaused {
                    contract_version: version.clone(),
                },
            );
        } else {
            env.events().publish(
                (symbol_short!("Goal"), symbol_short!("Unpause")),
                ContractUnpaused {
                    contract_version: version.clone(),
                },
            );
        }

        // Structured contract paused event with stable topics and payload
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("CfgPause")),
            ContractPausedEvent {
                admin: caller.clone(),
                paused,
                contract_version: version,
            },
        );
    }

    pub fn get_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    pub fn get_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("not initialized"))
    }

    /// Sets the platform fee in basis points (e.g. 50 = 0.5%).
    /// Only the admin can call this. Pass 0 to disable the fee.
    ///
    /// `admin` is the caller: [`require_admin`] insists this address signed the
    /// invocation *and* matches the address stored by `initialize`, so a caller
    /// cannot name itself admin (issue #913).
    pub fn set_fee(env: Env, admin: Address, bps: i128) {
        require_admin(&env, &admin);
        if bps < 0 {
            panic!("fee must be non-negative");
        }
        if bps > 10000 {
            panic!("fee must not exceed 10000 basis points");
        }
        let old_fee_bps = env
            .storage()
            .instance()
            .get(&DataKey::PlatformFeeBps)
            .unwrap_or(DEFAULT_PLATFORM_FEE_BPS);
        env.storage().instance().set(&DataKey::PlatformFeeBps, &bps);

        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("FeeSet")),
            PlatformFeeUpdatedEvent {
                admin: admin.clone(),
                old_fee_bps,
                new_fee_bps: bps,
            },
        );
    }

    /// Sets the address that receives platform fees on campaign claims.
    /// Only the admin can call this.
    pub fn set_fee_recipient(env: Env, admin: Address, recipient: Address) {
        require_admin(&env, &admin);
        if recipient == env.current_contract_address() {
            panic!("fee recipient cannot be the vault contract");
        }
        let old_recipient: Option<Address> = env.storage().instance().get(&DataKey::FeeRecipient);
        env.storage()
            .instance()
            .set(&DataKey::FeeRecipient, &recipient);

        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("RecipSet")),
            FeeRecipientUpdatedEvent {
                admin: admin.clone(),
                old_recipient,
                new_recipient: recipient.clone(),
            },
        );
    }

    /// Returns the current platform fee in basis points. Defaults to
    /// [`DEFAULT_PLATFORM_FEE_BPS`] (50) when not explicitly configured.
    pub fn get_platform_fee_bps(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::PlatformFeeBps)
            .unwrap_or(DEFAULT_PLATFORM_FEE_BPS)
    }

    /// Returns the fee recipient address, or `None` if not set.
    pub fn get_fee_recipient(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::FeeRecipient)
    }

    /// Returns the emergency-withdrawal grace period in seconds. Defaults to
    /// 30 days ([`DEFAULT_EMERGENCY_GRACE_PERIOD_SECONDS`]).
    pub fn get_emergency_grace_period(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::EmergencyGracePeriod)
            .unwrap_or(DEFAULT_EMERGENCY_GRACE_PERIOD_SECONDS)
    }

    /// Sets the emergency-withdrawal grace period in seconds. Admin only.
    /// The window must be positive and may not exceed the 30-day default, so
    /// the admin can only shorten the grace period.
    pub fn set_emergency_grace_period(env: Env, admin: Address, seconds: u64) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("not initialized"));
        if admin != stored_admin {
            panic!("caller is not admin");
        }
        if seconds == 0 {
            panic!("grace period must be positive");
        }
        if seconds > DEFAULT_EMERGENCY_GRACE_PERIOD_SECONDS {
            panic!("grace period cannot exceed 30 days");
        }
        env.storage()
            .instance()
            .set(&DataKey::EmergencyGracePeriod, &seconds);
    }

    /// Emergency withdrawal for a creator whose campaign is stuck.
    ///
    /// Available only after the campaign deadline plus the grace period
    /// (default 30 days, reducible by the admin) has elapsed with no claim.
    /// Returns every pledge to its contributor and terminates the campaign so
    /// the creator can no longer claim it.
    ///
    /// # Panics
    /// - `"campaign is still active"` — before the campaign deadline.
    /// - `"grace period not elapsed"` — within the grace window after the deadline.
    /// - `"campaign already withdrawn"` — the campaign was already emergency-withdrawn.
    ///
    /// # Events
    /// Emits `EmergencyWithdrawn` per token that had a pledge balance.
    pub fn emergency_withdraw(env: Env, campaign_id: u64, creator: Address) {
        require_not_paused(&env);
        creator.require_auth();

        let mut campaign = read_campaign(&env, campaign_id);
        if campaign.creator != creator {
            panic!("creator mismatch");
        }
        if campaign.claimed {
            panic!("campaign already claimed");
        }
        if campaign.canceled {
            panic!("campaign canceled");
        }
        if env.ledger().timestamp() < campaign.deadline {
            panic!("campaign is still active");
        }
        if env
            .storage()
            .persistent()
            .get::<_, bool>(&DataKey::EmergencyWithdrawn(campaign_id))
            .unwrap_or(false)
        {
            panic!("campaign already withdrawn");
        }

        let grace = Self::get_emergency_grace_period(env.clone());
        if env.ledger().timestamp() < campaign.deadline.saturating_add(grace) {
            panic!("grace period not elapsed");
        }

        require_campaign_accounting_intact(&env, campaign_id, &campaign);

        // Capture per-token pledge balances before they are returned, so the
        // EmergencyWithdrawn events report the correct amounts.
        let mut token_amounts: Vec<(Address, i128)> = Vec::new(&env);
        for token in campaign.accepted_tokens.iter() {
            let balance: i128 = env
                .storage()
                .persistent()
                .get(&DataKey::CampaignTokenBalance(campaign_id, token.clone()))
                .unwrap_or(0);
            if balance > 0 {
                token_amounts.push_back((token.clone(), balance));
            }
        }

        // Terminate the campaign first: the creator can no longer claim, and
        // no further contributions or refunds are possible.
        campaign.canceled = true;
        env.storage()
            .persistent()
            .set(&DataKey::Campaign(campaign_id), &campaign);
        env.storage()
            .persistent()
            .set(&DataKey::EmergencyWithdrawn(campaign_id), &true);

        let contributors_key = DataKey::Contributors(campaign_id);
        let contributors: Vec<Address> = env
            .storage()
            .persistent()
            .get(&contributors_key)
            .unwrap_or_else(|| Vec::new(&env));

        let mut any_refunded = false;
        for contributor in contributors.iter() {
            let refunded = refund_contributor(&env, &mut campaign, campaign_id, &contributor);
            if refunded > 0 {
                any_refunded = true;
            }
        }

        if !any_refunded {
            panic!("nothing to withdraw");
        }

        env.storage()
            .persistent()
            .set(&DataKey::Campaign(campaign_id), &campaign);

        for (token, amount) in token_amounts.iter() {
            env.events().publish(
                (symbol_short!("Goal"), symbol_short!("Emerg")),
                CampaignEmergencyWithdrawn {
                    campaign_id,
                    creator: creator.clone(),
                    token,
                    amount,
                },
            );
        }
    }

    /// Creator can cancel an active campaign, allowing contributors to refund.
    pub fn cancel_campaign(env: Env, campaign_id: u64, creator: Address) {
        require_not_paused(&env);
        creator.require_auth();
        let mut campaign = read_campaign(&env, campaign_id);
        if campaign.creator != creator {
            panic!("creator mismatch");
        }
        if campaign.claimed {
            panic!("campaign already claimed");
        }
        if campaign.canceled {
            panic!("campaign already canceled");
        }
        campaign.canceled = true;
        env.storage()
            .persistent()
            .set(&DataKey::Campaign(campaign_id), &campaign);
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("Cancel")),
            CampaignCanceled {
                campaign_id,
                creator,
            },
        );
    }

    pub fn create_campaign(
        env: Env,
        creator: Address,
        accepted_tokens: Vec<Address>,
        target_amount: i128,
        deadline: u64,
        metadata: String,
        max_per_contributor: i128,
        co_creators: Vec<Address>,
        approval_threshold: u32,
    ) -> u64 {
        // Privileged state transition: contract must not be paused, and the
        // declared creator must authorize the call (issue #893).
        //
        // All boundary validation below (issue #895) runs BEFORE any storage
        // mutation, so an invalid request never mutates contract state and
        // always surfaces as a stable, deterministic panic.
        require_not_paused(&env);
        require_creator_auth(&env, &creator);

        // ── amounts ─────────────────────────────────────────────────────
        if target_amount <= 0 {
            panic!("target amount must be positive");
        }
        if max_per_contributor < 0 {
            panic!("max_per_contributor must not be negative");
        }
        if max_per_contributor > 0 && max_per_contributor > target_amount {
            panic!("max_per_contributor must not exceed target_amount");
        }

        // ── deadlines ───────────────────────────────────────────────────
        if deadline <= env.ledger().timestamp() {
            panic!("deadline must be in the future");
        }
        if deadline - env.ledger().timestamp() > MAX_CAMPAIGN_DURATION_SECONDS {
            panic!("deadline exceeds maximum campaign duration");
        }

        // ── accepted tokens: shape first (cheap), then contents ─────────
        // The count check runs before the pairwise duplicate scan so the
        // O(n²) work is bounded by MAX_ACCEPTED_TOKENS² — an oversized list
        // is rejected before the quadratic scan is ever entered.
        if accepted_tokens.len() == 0 {
            panic!("accepted_tokens must not be empty");
        }
        if accepted_tokens.len() > MAX_ACCEPTED_TOKENS {
            panic!("too many accepted tokens");
        }

        let mut i = 0;
        while i < accepted_tokens.len() {
            let token = accepted_tokens.get(i).unwrap();
            require_valid_token(&env, &token);
            let mut j = i + 1;
            while j < accepted_tokens.len() {
                if token == accepted_tokens.get(j).unwrap() {
                    panic!("duplicate token addresses");
                }
                j += 1;
            }
            i += 1;
        }

        // ── co-creators validation ───────────────────────────────────────
        // If co_creators is provided, threshold must be > 0 and <= co_creators.len()
        // If threshold is 0, co_creators must be empty (backward compatible)
        if co_creators.len() > 0 {
            if approval_threshold == 0 {
                panic!("approval_threshold must be > 0 when co_creators provided");
            }
            if approval_threshold > co_creators.len() {
                panic!("approval_threshold cannot exceed number of co_creators");
            }
            // Check for duplicate co-creators
            let mut i = 0;
            while i < co_creators.len() {
                let addr = co_creators.get(i).unwrap();
                // Creator cannot be a co-creator
                if addr == creator {
                    panic!("creator cannot be a co-creator");
                }
                let mut j = i + 1;
                while j < co_creators.len() {
                    if addr == co_creators.get(j).unwrap() {
                        panic!("duplicate co-creator addresses");
                    }
                    j += 1;
                }
                i += 1;
            }
        } else if approval_threshold > 0 {
            panic!("co_creators must not be empty when approval_threshold > 0");
        }

        // ── metadata: bounded before it can enter storage ─────────────────
        require_valid_metadata(&metadata);

        let mut next_id: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::NextCampaignId)
            .unwrap_or(0);
        next_id += 1;

        let created_at = env.ledger().timestamp();

        let campaign = Campaign {
            creator: creator.clone(),
            accepted_tokens: accepted_tokens.clone(),
            target_amount,
            pledged_amount: 0,
            deadline,
            claimed: false,
            canceled: false,
            metadata: metadata.clone(),
            contributor_count: 0,
            created_at,
            co_creators: co_creators.clone(),
            approval_threshold,
        };

        env.storage()
            .persistent()
            .set(&DataKey::NextCampaignId, &next_id);
        env.storage()
            .persistent()
            .set(&DataKey::Campaign(next_id), &campaign);

        // Store the per-contributor cap only when a positive limit is set.
        // Absent key is equivalent to cap == 0 (no limit).
        if max_per_contributor > 0 {
            env.storage()
                .persistent()
                .set(&DataKey::ContributorCap(next_id), &max_per_contributor);
        }

        // Store co-creators and approval threshold for multi-sig campaigns
        if co_creators.len() > 0 {
            env.storage()
                .persistent()
                .set(&DataKey::CoCreators(next_id), &co_creators);
            env.storage()
                .persistent()
                .set(&DataKey::ApprovalThreshold(next_id), &approval_threshold);
        }

        // For backward compatibility, publish the first token in the event
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("Create")),
            CampaignCreated {
                campaign_id: next_id,
                creator,
                co_creators,
                approval_threshold,
                token: accepted_tokens.get(0).unwrap(),
                target_amount,
                deadline,
                metadata,
            },
        );

        // Structured creation event for off-chain indexers. Emitted only after
        // all storage writes succeed, so a failed transaction never produces a
        // misleading success event. Uses a distinct topic ("Created") so
        // indexers can subscribe without ambiguity with the legacy "Create"
        // event above.
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("Created")),
            CampaignCreatedEvent {
                campaign_id: next_id,
                creator: campaign.creator.clone(),
                accepted_tokens: campaign.accepted_tokens.clone(),
                target_amount: campaign.target_amount,
                deadline: campaign.deadline,
                metadata: campaign.metadata.clone(),
                max_per_contributor,
                co_creators: campaign.co_creators.clone(),
                approval_threshold: campaign.approval_threshold,
                created_at: campaign.created_at,
            },
        );

        next_id
    }

    /// Pledge `amount` of `token` to a campaign.
    ///
    /// Authorization (issue #898): `contributor` must sign, and the signature
    /// covers every argument, so it cannot be replayed for another campaign,
    /// token or amount. The vault contract itself can never be the
    /// contributor — a self-transfer would raise `pledged_amount` without
    /// moving any funds — and that check runs before auth or any storage read
    /// so it fails the same way every time.
    pub fn contribute(
        env: Env,
        campaign_id: u64,
        contributor: Address,
        token: Address,
        amount: i128,
    ) {
        require_not_paused(&env);
        if contributor == env.current_contract_address() {
            panic!("contributor cannot be the vault contract");
        }
        contributor.require_auth();

        let min_contribution: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MinContribution)
            .unwrap_or(MIN_CONTRIBUTION);
        if amount < min_contribution {
            panic!("contribution below minimum");
        }

        let mut campaign = read_campaign(&env, campaign_id);
        refresh_campaign_ttl(&env, campaign_id, &campaign);
        if campaign.claimed {
            panic!("campaign already claimed");
        }
        if campaign.canceled {
            panic!("campaign canceled");
        }
        // Campaign must be approved before accepting contributions
        if campaign.approval_threshold > 0 {
            let approval_key = DataKey::CampaignApproval(campaign_id);
            refresh_persistent_ttl(&env, &approval_key);
            let approval_count: u32 = env.storage().persistent().get(&approval_key).unwrap_or(0);
            if approval_count < campaign.approval_threshold {
                panic!("campaign not approved");
            }
        }
        if env.ledger().timestamp() >= campaign.deadline {
            panic!("campaign deadline reached");
        }
        let new_pledged = match campaign.pledged_amount.checked_add(amount) {
            Some(sum) => sum,
            None => panic!("campaign funding cap exceeded"),
        };
        if new_pledged > campaign.target_amount {
            panic!("campaign funding cap exceeded");
        }
        if !campaign.accepted_tokens.iter().any(|t| t == token) {
            panic!("token not accepted by this campaign");
        }

        // Enforce the per-contributor cap recorded at creation time. Before
        // this check the cap was written but never read (issue #895).
        let cap_key = DataKey::ContributorCap(campaign_id);
        refresh_persistent_ttl(&env, &cap_key);
        let cap: i128 = env.storage().persistent().get(&cap_key).unwrap_or(0);
        if cap > 0 {
            let mut already: i128 = 0;
            for t in campaign.accepted_tokens.iter() {
                let key = DataKey::Contribution(campaign_id, contributor.clone(), t);
                refresh_persistent_ttl(&env, &key);
                let prev_c: i128 = env.storage().persistent().get(&key).unwrap_or(0);
                already = already
                    .checked_add(prev_c)
                    .unwrap_or_else(|| panic!("per-contributor cap exceeded"));
            }
            if already.checked_add(amount).is_none_or(|sum| sum > cap) {
                panic!("per-contributor cap exceeded");
            }
        }

        let token_client = TokenClient::new(&env, &token);
        let contract_address = env.current_contract_address();
        token_client.transfer(&contributor, &contract_address, &amount);

        // Update campaign pledged amount (valuation)
        campaign.pledged_amount = new_pledged;

        // Only increment contributor_count on first-time pledge
        let has_contributed_key = DataKey::HasContributed(campaign_id, contributor.clone());
        refresh_persistent_ttl(&env, &has_contributed_key);
        let has_contributed: bool = env
            .storage()
            .persistent()
            .get(&has_contributed_key)
            .unwrap_or(false);
        if !has_contributed {
            campaign.contributor_count = campaign
                .contributor_count
                .checked_add(1)
                .unwrap_or_else(|| panic!("arithmetic overflow"));
            env.storage().persistent().set(&has_contributed_key, &true);
            // Track contributor for refund_all
            let contributors_key = DataKey::Contributors(campaign_id);
            let mut contributors: Vec<Address> = env
                .storage()
                .persistent()
                .get(&contributors_key)
                .unwrap_or_else(|| Vec::new(&env));
            contributors.push_back(contributor.clone());
            env.storage()
                .persistent()
                .set(&contributors_key, &contributors);
        }

        // Write updated campaign back to storage
        env.storage()
            .persistent()
            .set(&DataKey::Campaign(campaign_id), &campaign);

        let balance_key = DataKey::CampaignTokenBalance(campaign_id, token.clone());
        let current_balance: i128 = env.storage().persistent().get(&balance_key).unwrap_or(0);
        let new_balance = current_balance
            .checked_add(amount)
            .unwrap_or_else(|| panic!("arithmetic overflow"));
        env.storage()
            .persistent()
            .set(&balance_key, &new_balance);

        let contribution_key =
            DataKey::Contribution(campaign_id, contributor.clone(), token.clone());
        let current_contribution: i128 = env
            .storage()
            .persistent()
            .get(&contribution_key)
            .unwrap_or(0);
        let new_contribution = current_contribution
            .checked_add(amount)
            .unwrap_or_else(|| panic!("arithmetic overflow"));
        env.storage()
            .persistent()
            .set(&contribution_key, &new_contribution);

        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("Pledge")),
            CampaignPledged {
                campaign_id,
                contributor: contributor.clone(),
                token: token.clone(),
                amount,
            },
        );

        // Structured pledge event for off-chain indexers. Emitted only after
        // all storage writes succeed, so a failed transaction never produces a
        // misleading success event. Uses a distinct topic ("Pledged") so
        // indexers can subscribe without ambiguity with the legacy "Pledge"
        // event above.
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("Pledged")),
            CampaignPledgedEvent {
                campaign_id,
                contributor,
                token,
                amount,
                total_pledged: campaign.pledged_amount,
                contributor_count: campaign.contributor_count,
                token_balance: new_balance,
                contributor_total: new_contribution,
                pledged_at: env.ledger().timestamp(),
            },
        );
    }

    /// Updates the campaign metadata. Only the original creator can call this,
    /// and only before the campaign deadline. Emits a MetadataUpdated event
    /// containing both old and new values (issue #185).
    ///
    /// The event is published last, after the campaign record is written, so a
    /// consumer never sees an event for a value that was not committed. A
    /// rejected call panics before the write and publishes nothing. The event
    /// carries the complete change (`old_metadata` -> `new_metadata`), so each
    /// committed update can be reconstructed from the log exactly once
    /// (issue #1524).
    pub fn update_metadata(env: Env, campaign_id: u64, creator: Address, new_metadata: String) {
        require_not_paused(&env);
        creator.require_auth();
        let mut campaign = read_campaign(&env, campaign_id);
        if campaign.creator != creator {
            panic!("creator mismatch");
        }
        if campaign.claimed {
            panic!("campaign already claimed");
        }
        if campaign.canceled {
            panic!("campaign canceled");
        }
        if env.ledger().timestamp() >= campaign.deadline {
            panic!("campaign deadline reached");
        }
        let old_metadata = campaign.metadata.clone();
        campaign.metadata = new_metadata.clone();
        env.storage()
            .persistent()
            .set(&DataKey::Campaign(campaign_id), &campaign);
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("MetaUpd")),
            MetadataUpdated {
                campaign_id,
                creator,
                old_metadata,
                new_metadata,
            },
        );
    }

    /// Requests a deadline extension for a campaign. The caller must be an
    /// existing contributor. The requester auto-approves their own request,
    /// which is reported as an [`ExtensionApproved`] event. If that vote is
    /// already a majority the extension is committed immediately.
    /// new_deadline must be later than the current deadline and within
    /// MAX_CAMPAIGN_DURATION_SECONDS of the campaign's creation (issue #192).
    /// Only one request may be pending per campaign.
    pub fn request_deadline_extension(
        env: Env,
        campaign_id: u64,
        caller: Address,
        new_deadline: u64,
    ) {
        require_not_paused(&env);
        caller.require_auth();
        let mut campaign = read_campaign(&env, campaign_id);
        if campaign.claimed {
            panic!("campaign already claimed");
        }
        if campaign.canceled {
            panic!("campaign canceled");
        }
        if new_deadline <= campaign.deadline {
            panic!("new deadline must be after current deadline");
        }
        let max_deadline = match campaign.created_at.checked_add(MAX_CAMPAIGN_DURATION_SECONDS) {
            Some(max) => max,
            None => panic!("new deadline exceeds maximum campaign duration"),
        };
        if new_deadline > max_deadline {
            panic!("new deadline exceeds maximum campaign duration");
        }

        // Caller must be a contributor
        let is_contributor = campaign.accepted_tokens.iter().any(|token| {
            let key = DataKey::Contribution(campaign_id, caller.clone(), token.clone());
            let amount: i128 = env.storage().persistent().get(&key).unwrap_or(0);
            amount > 0
        });
        if !is_contributor {
            panic!("caller is not a contributor");
        }

        // Only one extension request may be pending at a time. Overwriting a
        // request would reset its tally while the earlier votes stay in
        // storage, so a vote could no longer be attributed to one request.
        let request_key = DataKey::ExtensionRequest(campaign_id);
        if env.storage().persistent().has(&request_key) {
            panic!("extension request already pending");
        }

        let request = ExtensionRequest {
            new_deadline,
            requested_by: caller.clone(),
            approval_count: 1, // requester auto-approves
        };
        // Mark requester as having voted
        env.storage()
            .persistent()
            .set(&DataKey::ExtensionVote(campaign_id, caller.clone()), &true);

        // The requester's auto-approval counts toward the majority just like an
        // explicit `approve_extension` vote. Commit the change when it already
        // reaches the threshold so the emitted events match stored state.
        let old_deadline = campaign.deadline;
        let extended = campaign.contributor_count > 0
            && request
                .approval_count
                .checked_mul(2)
                .is_none_or(|doubled| doubled > campaign.contributor_count);
        if extended {
            campaign.deadline = request.new_deadline;
            env.storage()
                .persistent()
                .set(&DataKey::Campaign(campaign_id), &campaign);
            clear_extension_votes(&env, campaign_id);
        } else {
            env.storage().persistent().set(&request_key, &request);
        }

        // Events are emitted only after every storage write above, so a failed
        // transaction never leaves an event for state that was not committed.
        // The request is announced first, then its auto-approval, and the
        // committed deadline change (if any) follows them.
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("ExtReq")),
            ExtensionRequested {
                campaign_id,
                requested_by: caller.clone(),
                new_deadline,
            },
        );
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("ExtAppr")),
            ExtensionApproved {
                campaign_id,
                approver: caller,
                approval_count: 1,
            },
        );
        if extended {
            env.events().publish(
                (symbol_short!("Goal"), symbol_short!("Extended")),
                DeadlineExtended {
                    campaign_id,
                    old_deadline,
                    new_deadline: request.new_deadline,
                },
            );
        }
    }

    /// Votes to approve a pending deadline extension. The caller must be an
    /// existing contributor and must not have already voted. When approvals
    /// exceed 50% of the contributor count, the new deadline is applied, the
    /// pending request is cleared, and the round's votes are discarded so a
    /// later request starts with a fresh tally (issue #192).
    pub fn approve_extension(env: Env, campaign_id: u64, caller: Address) {
        require_not_paused(&env);
        caller.require_auth();
        let mut campaign = read_campaign(&env, campaign_id);
        if campaign.claimed {
            panic!("campaign already claimed");
        }
        if campaign.canceled {
            panic!("campaign canceled");
        }

        // Caller must be a contributor
        let is_contributor = campaign.accepted_tokens.iter().any(|token| {
            let key = DataKey::Contribution(campaign_id, caller.clone(), token.clone());
            let amount: i128 = env.storage().persistent().get(&key).unwrap_or(0);
            amount > 0
        });
        if !is_contributor {
            panic!("caller is not a contributor");
        }

        let vote_key = DataKey::ExtensionVote(campaign_id, caller.clone());
        let already_voted: bool = env.storage().persistent().get(&vote_key).unwrap_or(false);
        if already_voted {
            panic!("already voted");
        }

        let request_key = DataKey::ExtensionRequest(campaign_id);
        let mut request: ExtensionRequest = env
            .storage()
            .persistent()
            .get(&request_key)
            .unwrap_or_else(|| panic!("no extension request"));

        env.storage().persistent().set(&vote_key, &true);
        request.approval_count = request
            .approval_count
            .checked_add(1)
            .unwrap_or_else(|| panic!("arithmetic overflow"));

        // Majority threshold: approval_count * 2 > contributor_count
        let old_deadline = campaign.deadline;
        let extended = campaign.contributor_count > 0
            && request
                .approval_count
                .checked_mul(2)
                .is_none_or(|doubled| doubled > campaign.contributor_count);
        if extended {
            campaign.deadline = request.new_deadline;
            env.storage()
                .persistent()
                .set(&DataKey::Campaign(campaign_id), &campaign);
            env.storage().persistent().remove(&request_key);
            // Drop this round's votes so the next extension request starts
            // from a clean tally instead of inheriting stale vote records.
            clear_extension_votes(&env, campaign_id);
        } else {
            env.storage().persistent().set(&request_key, &request);
        }

        // Events are emitted only after every storage write above, so a failed
        // transaction never leaves an event for state that was not committed.
        // The approval is always reported; the deadline change follows it, once.
        env.events().publish(
            (symbol_short!("Goal"), symbol_short!("ExtAppr")),
            ExtensionApproved {
                campaign_id,
                approver: caller,
                approval_count: request.approval_count,
            },
        );
        if extended {
            env.events().publish(
                (symbol_short!("Goal"), symbol_short!("Extended")),
                DeadlineExtended {
                    campaign_id,
                    old_deadline,
                    new_deadline: campaign.deadline,
                },
            );
        }
    }

    /// Returns the pending extension request for a campaign, if one exists.
    pub fn get_extension_request(env: Env, campaign_id: u64) -> Option<ExtensionRequest> {
        env.storage()
            .persistent()
            .get(&DataKey::ExtensionRequest(campaign_id))
    }

    pub fn claim(env: Env, campaign_id: u64, creator: Address) {
        require_not_paused(&env);
        creator.require_auth();

        let mut campaign = read_campaign(&env, campaign_id);
        refresh_campaign_ttl(&env, campaign_id, &campaign);
        if campaign.creator != creator {
            panic!("creator mismatch");
        }
        if campaign.claimed {
            panic!("campaign already claimed");
        }
        if campaign.canceled {
            panic!("campaign canceled");
        }
        if creator == env.current_contract_address() {
            panic!("creator cannot be the vault contract");
        }
        // Campaign must be approved before claiming
        if campaign.approval_threshold > 0 {
            let approval_count: u32 = env
                .storage()
                .persistent()
                .get(&DataKey::CampaignApproval(campaign_id))
                .unwrap_or(0);
            if approval_count < campaign.approval_threshold {
                panic!("campaign not approved");
            }
        }
        if env.ledger().timestamp() < campaign.deadline {
            panic!("campaign is still active");
        }
        if campaign.pledged_amount < campaign.target_amount {
            panic!("campaign is not funded");
        }

        // Every contribution and per-token balance must still be readable
        // before any funds move: an expired entry would otherwise make this
        // loop skip a token and strand its escrow.
        require_campaign_accounting_intact(&env, campaign_id, &campaign);

        // Authorization is enforced above: only the campaign creator (the
        // stored `creator`) can claim, and the signature covers campaign_id.
        // No other signer can trigger this privileged state transition.
        //
        // Atomicity (issue #1512): all validation above runs before the first
        // storage write or token transfer, and the `claimed` flag plus the
        // per-token balance zeroing are written only after every transfer has
        // succeeded. If any check or transfer fails, the invocation panics
        // before the first write and Soroban rolls back the whole call, so no
        // partial claim (claimed flag set, or some balances cleared) can be
        // committed.
        let contract_address = env.current_contract_address();

        let fee_bps: i128 = env
            .storage()
            .instance()
            .get(&DataKey::PlatformFeeBps)
            .unwrap_or(DEFAULT_PLATFORM_FEE_BPS);
        let fee_recipient: Option<Address> = env.storage().instance().get(&DataKey::FeeRecipient);
        let take_fee = fee_bps > 0;

        // Phase 1: move every token balance out of escrow. No storage is
        // mutated here, so a failing transfer aborts the claim with the
        // campaign still unclaimed and all balances intact.
        for token in campaign.accepted_tokens.iter() {
            let balance_key = DataKey::CampaignTokenBalance(campaign_id, token.clone());
            let balance: i128 = env.storage().persistent().get(&balance_key).unwrap_or(0);

            if balance > 0 {
                let token_client = TokenClient::new(&env, &token);

                if take_fee {
                    if let Some(ref recipient) = fee_recipient {
                        let fee_amount = balance
                            .checked_mul(fee_bps)
                            .unwrap_or_else(|| panic!("arithmetic overflow"))
                            .checked_div(10000)
                            .unwrap_or_else(|| panic!("arithmetic overflow"));
                        let creator_amount = balance
                            .checked_sub(fee_amount)
                            .unwrap_or_else(|| panic!("arithmetic overflow"));

                        if fee_amount > 0 {
                            token_client.transfer(&contract_address, recipient, &fee_amount);
                            env.events().publish(
                                (symbol_short!("Goal"), symbol_short!("Fee")),
                                FeeCollected {
                                    campaign_id,
                                    token: token.clone(),
                                    fee_amount,
                                    fee_recipient: recipient.clone(),
                                },
                            );
                        }
                        token_client.transfer(&contract_address, &creator, &creator_amount);
                    } else {
                        token_client.transfer(&contract_address, &creator, &balance);
                    }
                } else {
                    token_client.transfer(&contract_address, &creator, &balance);
                }
            }
        }

        // Phase 2: every transfer succeeded, so commit the claim. The claimed
        // flag and the balance zeroing are written together after the funds
        // have moved, never before.
        campaign.claimed = true;
        env.storage()
            .persistent()
            .set(&DataKey::Campaign(campaign_id), &campaign);

        for token in campaign.accepted_tokens.iter() {
            let balance_key = DataKey::CampaignTokenBalance(campaign_id, token.clone());
            let balance: i128 = env.storage().persistent().get(&balance_key).unwrap_or(0);

            if balance > 0 {
                // Clear the balance
                env.storage().persistent().set(&balance_key, &0_i128);

                env.events().publish(
                    (symbol_short!("Goal"), symbol_short!("Claim")),
                    CampaignClaimed {
                        campaign_id,
                        creator: creator.clone(),
                        token: token.clone(),
                        amount: balance,
                    },
                );
            }
        }
    }

    pub fn refund(env: Env, campaign_id: u64, contributor: Address) {
        require_not_paused(&env);
        contributor.require_auth();

        let mut campaign = read_campaign(&env, campaign_id);
        refresh_campaign_ttl(&env, campaign_id, &campaign);
        if campaign.claimed {
            panic!("campaign already claimed");
        }
        if !campaign.canceled && env.ledger().timestamp() < campaign.deadline {
            panic!("campaign is still active");
        }
        if !campaign.canceled && campaign.pledged_amount >= campaign.target_amount {
            panic!("funded campaigns cannot be refunded");
        }

        require_campaign_accounting_intact(&env, campaign_id, &campaign);

        let total_refunded = refund_contributor(&env, &mut campaign, campaign_id, &contributor);

        if total_refunded == 0 {
            panic!("nothing to refund");
        }

        env.storage()
            .persistent()
            .set(&DataKey::Campaign(campaign_id), &campaign);
    }

    /// Refund every contributor of a failed or canceled campaign in one call.
    ///
    /// Authorization (issue #898): admin only. This closes out every
    /// contributor's position at once, so it is a privileged transition; it
    /// used to be callable by anyone. The stored admin must sign, checked
    /// before the campaign is read so an unauthorized call fails the same way
    /// regardless of campaign state. Contributors who want their own funds
    /// back without the admin keep using `refund`, which only they can sign.
    pub fn refund_all(env: Env, campaign_id: u64) {
        require_not_paused(&env);
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic!("not initialized"));
        admin.require_auth();

        let mut campaign = read_campaign(&env, campaign_id);
        refresh_campaign_ttl(&env, campaign_id, &campaign);
        if campaign.claimed {
            panic!("campaign already claimed");
        }
        if !campaign.canceled && env.ledger().timestamp() < campaign.deadline {
            panic!("campaign is still active");
        }
        if !campaign.canceled && campaign.pledged_amount >= campaign.target_amount {
            panic!("funded campaigns cannot be refunded");
        }

        require_campaign_accounting_intact(&env, campaign_id, &campaign);

        let contributors_key = DataKey::Contributors(campaign_id);
        let contributors: Vec<Address> = env
            .storage()
            .persistent()
            .get(&contributors_key)
            .unwrap_or_else(|| Vec::new(&env));

        let mut any_refunded = false;
        for contributor in contributors.iter() {
            let refunded = refund_contributor(&env, &mut campaign, campaign_id, &contributor);
            if refunded > 0 {
                any_refunded = true;
            }
        }

        if !any_refunded {
            panic!("nothing to refund");
        }

        env.storage()
            .persistent()
            .set(&DataKey::Campaign(campaign_id), &campaign);
    }

    pub fn get_campaign(env: Env, campaign_id: u64) -> Campaign {
        read_campaign(&env, campaign_id)
    }

    pub fn get_contribution(
        env: Env,
        campaign_id: u64,
        contributor: Address,
        token: Address,
    ) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Contribution(campaign_id, contributor, token))
            .unwrap_or(0)
    }

    pub fn get_campaign_token_balance(env: Env, campaign_id: u64, token: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::CampaignTokenBalance(campaign_id, token))
            .unwrap_or(0)
    }

    pub fn get_contributor_count(env: Env, campaign_id: u64) -> u32 {
        read_campaign(&env, campaign_id).contributor_count
    }

    pub fn get_next_campaign_id(env: Env) -> u64 {
        env.storage()
            .persistent()
            .get(&DataKey::NextCampaignId)
            .unwrap_or(0)
    }

    /// Returns how many campaigns have been created. Uses the same counter as
    /// [`Self::get_next_campaign_id`] ([`DataKey::NextCampaignId`]): sequential ids `1..=count`.
    pub fn get_campaign_count(env: Env) -> u64 {
        Self::get_next_campaign_id(env)
    }

    pub fn get_version(env: Env) -> String {
        let stored_version: Option<String> =
            env.storage().instance().get(&DataKey::ContractVersion);

        match stored_version {
            Some(version) => version,
            None => {
                let version = String::from_str(&env, CONTRACT_VERSION);
                env.storage()
                    .instance()
                    .set(&DataKey::ContractVersion, &version);
                version
            }
        }
    }

    /// Migrate campaign records from an old contract instance to this one.
    ///
    /// Only the admin may call this. Already-migrated source IDs (tracked per
    /// `old_contract_id`) are silently skipped (idempotent). A `Migrated`
    /// event is emitted for each campaign that is newly imported.
    ///
    /// `source_ids`  – original campaign IDs from the old contract (used as
    ///                 dedup keys; must have the same length as `campaigns`).
    /// `campaigns`   – the campaign structs pre-fetched from the old contract
    ///                 by the admin off-chain before calling this function.
    pub fn migrate(
        env: Env,
        admin: Address,
        old_contract_id: Address,
        source_ids: Vec<u64>,
        campaigns: Vec<Campaign>,
    ) {
        require_admin(&env, &admin);
        assert!(
            source_ids.len() == campaigns.len(),
            "source_ids and campaigns must have the same length"
        );

        for i in 0..source_ids.len() {
            let source_id = source_ids.get(i).unwrap();
            let migration_key = DataKey::MigratedId(old_contract_id.clone(), source_id);

            if env.storage().persistent().has(&migration_key) {
                continue; // already migrated — skip
            }

            let campaign = campaigns.get(i).unwrap();

            let next_id: u64 = env
                .storage()
                .persistent()
                .get(&DataKey::NextCampaignId)
                .unwrap_or(0);
            env.storage()
                .persistent()
                .set(&DataKey::Campaign(next_id), &campaign);
            env.storage()
                .persistent()
                .set(&DataKey::NextCampaignId, &(next_id + 1));

            // Mark as migrated so this call is idempotent
            env.storage().persistent().set(&migration_key, &true);

            env.events().publish(
                (symbol_short!("Goal"), symbol_short!("Migrated")),
                (old_contract_id.clone(), source_id, next_id),
            );
        }
    }

    pub fn get_deploy_info(env: Env) -> DeployInfo {
        let version = Self::get_version(env.clone());
        let deployed_at: u64 = match env.storage().instance().get(&DataKey::DeploymentTimestamp) {
            Some(ts) => ts,
            None => {
                let ts = env.ledger().timestamp();
                env.storage()
                    .instance()
                    .set(&DataKey::DeploymentTimestamp, &ts);
                ts
            }
        };
        DeployInfo {
            version,
            deployed_at,
        }
    }

    /// Approves a campaign as a co-creator. When the approval threshold is
    /// reached, the campaign transitions from pending to active state.
    pub fn approve_campaign(env: Env, campaign_id: u64, approver: Address) {
        approver.require_auth();
        require_not_paused(&env);

        let campaign = read_campaign(&env, campaign_id);

        // Campaign must be in pending state (not yet approved)
        if campaign.claimed || campaign.canceled {
            panic!("campaign already finalized");
        }

        // Check if campaign requires approval (has co-creators)
        let threshold = governance::get_approval_threshold(&env, campaign_id);
        if threshold == 0 {
            panic!("campaign does not require approval");
        }

        // Approver must be a co-creator
        if !governance::is_co_creator(&env, campaign_id, &approver) {
            panic!("approver is not a co-creator");
        }

        // Approver must not have already approved
        if governance::has_approved(&env, campaign_id, &approver) {
            panic!("already approved");
        }

        // Record the approval
        governance::mark_approved(&env, campaign_id, &approver);
        let approval_count = governance::record_approval(&env, campaign_id);

        // Check if threshold is met
        if approval_count >= threshold {
            // Campaign is now approved - emit event
            env.events().publish(
                (symbol_short!("Goal"), symbol_short!("Approved")),
                CampaignApproved {
                    campaign_id,
                    approver: approver.clone(),
                    approval_count,
                    threshold,
                },
            );
        } else {
            // Emit partial approval event
            env.events().publish(
                (symbol_short!("Goal"), symbol_short!("ApprAdd")),
                CampaignApprovalAdded {
                    campaign_id,
                    approver: approver.clone(),
                    approval_count,
                    threshold,
                },
            );
        }
    }

    /// Returns the list of co-creators for a campaign.
    pub fn get_co_creators(env: Env, campaign_id: u64) -> Vec<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::CoCreators(campaign_id))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Returns the number of approvals received for a campaign.
    pub fn get_campaign_approvals(env: Env, campaign_id: u64) -> u32 {
        governance::get_approval_count(&env, campaign_id)
    }

    /// Checks if a campaign has met its approval threshold.
    pub fn is_campaign_approved(env: Env, campaign_id: u64) -> bool {
        let threshold = governance::get_approval_threshold(&env, campaign_id);
        if threshold == 0 {
            return true; // No threshold means auto-approved (backward compatible)
        }
        let count = governance::get_approval_count(&env, campaign_id);
        count >= threshold
    }
}

/// Authorization guard for the contract's configuration entry points.
///
/// Every privileged configuration call (`set_paused`, `set_fee`,
/// `set_fee_recipient`, `migrate`) must be signed by the address stored by
/// `initialize`. Keeping the check in one place means a new setter cannot
/// accidentally ship with only a parameter comparison (or only `require_auth`)
/// and the panic strings stay stable and documented in `CONTRACT_ABI.md`:
///
/// * `"not initialized"` — no admin was stored yet.
/// * `"caller is not admin"` — the caller signed, but is not that admin.
fn require_admin(env: &Env, caller: &Address) {
    caller.require_auth();
    let admin: Address = env
        .storage()
        .instance()
        .get(&DataKey::Admin)
        .unwrap_or_else(|| panic!("not initialized"));
    if caller != &admin {
        panic!("caller is not admin");
    }
}

/// Guards creator-owned entry points against unauthorised or nonsensical
/// callers before any campaign state can be written.
fn require_creator_auth(env: &Env, creator: &Address) {
    creator.require_auth();
    if creator == &env.current_contract_address() {
        panic!("creator cannot be the campaign contract");
    }
}

fn require_not_paused(env: &Env) {
    if env
        .storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
    {
        panic!("contract is paused");
    }
}

fn read_campaign(env: &Env, campaign_id: u64) -> Campaign {
    env.storage()
        .persistent()
        .get(&DataKey::Campaign(campaign_id))
        .unwrap_or_else(|| panic!("campaign not found"))
}

/// Removes every per-contributor vote for a campaign's extension request. A
/// committed extension ends the voting round; keeping the flags would prevent
/// those contributors from voting on a later request.
fn clear_extension_votes(env: &Env, campaign_id: u64) {
    let contributors: Vec<Address> = env
        .storage()
        .persistent()
        .get(&DataKey::Contributors(campaign_id))
        .unwrap_or_else(|| Vec::new(env));
    for contributor in contributors.iter() {
        env.storage()
            .persistent()
            .remove(&DataKey::ExtensionVote(campaign_id, contributor));
    }
}

/// Refresh a persistent entry that is still present. An already archived entry
/// cannot be revived; [`require_campaign_accounting_intact`] detects that case
/// before any funds move.
fn refresh_persistent_ttl(env: &Env, key: &DataKey) {
    let storage = env.storage().persistent();
    if storage.has(key) {
        storage.extend_ttl(
            key,
            CAMPAIGN_STORAGE_TTL_THRESHOLD,
            CAMPAIGN_STORAGE_TTL_EXTEND_TO,
        );
    }
}

/// Refresh the campaign record and the per-token balance entries a settlement
/// will read or rewrite, so they cannot be archived part-way through the call.
fn refresh_campaign_ttl(env: &Env, campaign_id: u64, campaign: &Campaign) {
    refresh_persistent_ttl(env, &DataKey::Campaign(campaign_id));
    refresh_persistent_ttl(env, &DataKey::Contributors(campaign_id));
    for token in campaign.accepted_tokens.iter() {
        refresh_persistent_ttl(
            env,
            &DataKey::CampaignTokenBalance(campaign_id, token.clone()),
        );
    }
}

/// Storage-lifetime preflight for every path that moves escrowed funds.
///
/// Persistent entries expire independently: the campaign can still be present
/// while one contribution or one per-token balance has been archived. Soroban
/// reads a missing entry as zero, so without this check a settlement would
/// silently skip that token, mark the campaign claimed, and leave the funds
/// stranded. Rebuild each per-token total from the live contribution entries
/// first; any disagreement means an entry went missing, so abort before the
/// first transfer (Soroban rolls the whole invocation back) instead of paying
/// part of the campaign.
fn require_campaign_accounting_intact(env: &Env, campaign_id: u64, campaign: &Campaign) {
    let contributors: Vec<Address> = env
        .storage()
        .persistent()
        .get(&DataKey::Contributors(campaign_id))
        .unwrap_or_else(|| Vec::new(env));

    let mut total: i128 = 0;
    for token in campaign.accepted_tokens.iter() {
        let balance_key = DataKey::CampaignTokenBalance(campaign_id, token.clone());
        let stored: i128 = env.storage().persistent().get(&balance_key).unwrap_or(0);
        refresh_persistent_ttl(env, &balance_key);

        let mut summed: i128 = 0;
        for contributor in contributors.iter() {
            let contribution_key =
                DataKey::Contribution(campaign_id, contributor.clone(), token.clone());
            let amount: i128 = env
                .storage()
                .persistent()
                .get(&contribution_key)
                .unwrap_or(0);
            summed = match summed.checked_add(amount) {
                Some(s) => s,
                None => panic!("campaign storage expired"),
            };
            refresh_persistent_ttl(env, &contribution_key);
        }

        if stored != summed {
            panic!("campaign storage expired");
        }
        total = match total.checked_add(stored) {
            Some(t) => t,
            None => panic!("campaign storage expired"),
        };
    }

    if total != campaign.pledged_amount {
        panic!("campaign storage expired");
    }
}

fn refund_contributor(
    env: &Env,
    campaign: &mut Campaign,
    campaign_id: u64,
    contributor: &Address,
) -> i128 {
    let mut total_refunded = 0_i128;
    let contract_address = env.current_contract_address();
    for token in campaign.accepted_tokens.iter() {
        let contribution_key =
            DataKey::Contribution(campaign_id, contributor.clone(), token.clone());
        let amount: i128 = env
            .storage()
            .persistent()
            .get(&contribution_key)
            .unwrap_or(0);
        if amount > 0 {
            refresh_persistent_ttl(env, &contribution_key);
            let balance_key = DataKey::CampaignTokenBalance(campaign_id, token.clone());
            refresh_persistent_ttl(env, &balance_key);
            let token_client = TokenClient::new(env, &token);
            token_client.transfer(&contract_address, contributor, &amount);
            env.storage().persistent().set(&contribution_key, &0_i128);
            let balance: i128 = env.storage().persistent().get(&balance_key).unwrap_or(0);
            let new_balance = balance
                .checked_sub(amount)
                .unwrap_or_else(|| panic!("arithmetic underflow"));
            env.storage()
                .persistent()
                .set(&balance_key, &new_balance);
            campaign.pledged_amount = campaign
                .pledged_amount
                .checked_sub(amount)
                .unwrap_or_else(|| panic!("arithmetic underflow"));
            total_refunded = total_refunded
                .checked_add(amount)
                .unwrap_or_else(|| panic!("arithmetic overflow"));
            env.events().publish(
                (symbol_short!("Goal"), symbol_short!("Refund")),
                CampaignRefunded {
                    campaign_id,
                    contributor: contributor.clone(),
                    token: token.clone(),
                    amount,
                },
            );
        }
    }
    total_refunded
}
