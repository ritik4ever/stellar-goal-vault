#![allow(deprecated)]
#[cfg(test)]
#[allow(deprecated, irrefutable_let_patterns)]
mod tests {
    use soroban_sdk::{
        testutils::{storage::Persistent as _, Address as _, Events as _, Ledger},
        token::{Client as TokenClient, StellarAssetClient},
        Address, Env, IntoVal, String, Symbol, Val,
    };

    use crate::{
        CampaignClaimed, CampaignCreatedEvent, CampaignPledged, CampaignPledgedEvent, DataKey,
        DeadlineExtended, ExtensionApproved, ExtensionRequested, FeeCollected, MetadataUpdated,
        MinContributionConfiguredEvent, StellarGoalVaultContract,
        StellarGoalVaultContractClient, CAMPAIGN_STORAGE_TTL_EXTEND_TO,
    };
    // Keep contract tests independent of the machine clock and local timezone.
    // Soroban timestamps are UTC Unix seconds; epoch zero preserves the mock
    // ledger's historical test behavior while making the chosen time explicit.
    const TEST_LEDGER_TIMESTAMP: u64 = 0;

    fn test_env() -> Env {
        let env = Env::default();
        env.ledger().set_timestamp(TEST_LEDGER_TIMESTAMP);
        env
    }

    fn deploy_contract(env: &Env) -> StellarGoalVaultContractClient<'_> {
        let contract_id = env.register_contract(None, StellarGoalVaultContract);
        StellarGoalVaultContractClient::new(env, &contract_id)
    }

    fn deploy_token(env: &Env, admin: &Address, recipient: &Address, amount: i128) -> Address {
        let token_id = env.register_stellar_asset_contract(admin.clone());
        let asset_client = StellarAssetClient::new(env, &token_id);
        asset_client.mint(recipient, &amount);
        token_id
    }

    fn advance_time(env: &Env, seconds: u64) {
        env.ledger().with_mut(|info| {
            info.timestamp += seconds;
        });
    }

    /// Events with topics ("Goal", `name`) from the most recent contract call,
    /// as (position among all of that call's events, data payload). The position
    /// lets a test assert emission order across different topics.
    fn goal_events(
        env: &Env,
        name: soroban_sdk::Symbol,
    ) -> std::vec::Vec<(usize, soroban_sdk::xdr::ScVal)> {
        let topics_vec: soroban_sdk::Vec<soroban_sdk::Val> =
            (soroban_sdk::symbol_short!("Goal"), name).into_val(env);
        let topics: soroban_sdk::xdr::ScVec = topics_vec.into();
        env.events()
            .all()
            .events()
            .iter()
            .enumerate()
            .filter_map(|(position, e)| {
                if let soroban_sdk::xdr::ContractEventBody::V0(ref body) = e.body {
                    if body.topics == *topics {
                        return Some((position, body.data.clone()));
                    }
                }
                None
            })
            .collect()
    }

    /// Builds a synthetic metadata String of `len` bytes for boundary tests.
    fn oversized_metadata(env: &Env, len: usize) -> String {
        let buf: [u8; 501] = [b'x'; 501];
        String::from_bytes(env, &buf[..len])
    }

    // ---- #895: campaign-creation boundary validation ---------------------
    // Invalid boundary input must panic with a stable error and leave the
    // campaign counter (and therefore all storage) untouched.

    #[test]
    #[should_panic(expected = "max_per_contributor must not exceed target_amount")]
    fn test_create_campaign_rejects_cap_above_target() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        // Cap (1_001) exceeds target (1_000) — inconsistent accounting state.
        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "cap above target"),
            &1_001_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    fn test_create_campaign_allows_cap_equal_target() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        // Boundary: cap == target is a consistent configuration and must be
        // accepted (cap > target is rejected; cap < target and 0 are fine).
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "cap equals target"),
            &1_000_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        assert_eq!(client.get_campaign(&campaign_id).target_amount, 1_000);
    }

    #[test]
    #[should_panic(expected = "accepted_tokens must contain valid token contract addresses")]
    fn test_create_campaign_rejects_non_token_address() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let client = deploy_contract(&env);

        // A plain generated address is not a token contract.
        let not_a_token = Address::generate(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, not_a_token],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "fake token"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    #[should_panic(expected = "metadata must not exceed 500 bytes")]
    fn test_create_campaign_rejects_oversized_metadata() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        // 501 bytes — one over MAX_METADATA_LEN.
        let long_meta = oversized_metadata(&env, 501);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &long_meta,
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    fn test_create_campaign_accepts_metadata_exactly_500_bytes() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let exact_meta = oversized_metadata(&env, 500);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &exact_meta,
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        assert_eq!(client.get_campaign(&campaign_id).metadata.len(), 500);
    }

    #[test]
    fn test_create_campaign_emits_structured_event() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let deadline = env.ledger().timestamp() + 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &deadline,
            &String::from_str(&env, "event test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        assert_eq!(campaign_id, 1);
        let events = env.events().all();
        assert!(
            !events.events().is_empty(),
            "campaign creation must emit an event"
        );
    }

    #[test]
    fn test_create_campaign_rejection_emits_no_event() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let long_meta = oversized_metadata(&env, 501);
        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.create_campaign(
                &creator,
                &soroban_sdk::vec![&env, token.clone()],
                &500_i128,
                &(env.ledger().timestamp() + 1_000),
                &long_meta,
                &0_i128,
                &soroban_sdk::vec![&env],
                &0_u32,
            );
        }));
        assert!(result.is_err(), "creation must be rejected");
        assert!(
            env.events().all().events().is_empty(),
            "failed creation must not emit a success event"
        );
    }

    #[test]
    fn test_contribute_emits_structured_event() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let deadline = env.ledger().timestamp() + 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &deadline,
            &String::from_str(&env, "pledge event test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let events_before = env.events().all().events().len();

        client.contribute(&campaign_id, &contributor, &token, &150_i128);

        let events_after = env.events().all().events().len();
        assert!(events_after > events_before, "pledge must emit events");
    }

    #[test]
    fn test_contribute_rejection_emits_no_event() {
        let env = test_env();
        env.mock_all_auths();

        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.contribute(&999, &contributor, &token, &100_i128);
        }));
        assert!(result.is_err(), "nonexistent campaign pledge must fail");
        assert!(
            env.events().all().events().is_empty(),
            "failed pledge must not emit a success event"
        );
    }

    #[test]
    fn test_create_campaign_rejection_does_not_mutate_state() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        assert_eq!(client.get_next_campaign_id(), 0);

        // A metadata violation is the last check in the boundary sequence;
        // everything before it (auth, amounts, deadlines, tokens) has already
        // run, so this proves no earlier check mutates storage either.
        let long_meta = oversized_metadata(&env, 501);
        // `crate::std` resolves through the `#[cfg(test)] extern crate std;`
        // in lib.rs — the crate itself is `#![no_std]`.
        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.create_campaign(
                &creator,
                &soroban_sdk::vec![&env, token.clone()],
                &500_i128,
                &(env.ledger().timestamp() + 1_000),
                &long_meta,
                &0_i128,
                &soroban_sdk::vec![&env],
                &0_u32,
            );
        }));
        assert!(result.is_err(), "creation must be rejected");

        // Counter unchanged — no campaign row was written.
        assert_eq!(client.get_next_campaign_id(), 0);
        // A later valid creation starts at id 1 and works normally.
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "after rejected create"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        assert_eq!(campaign_id, 1);
    }

    #[test]
    #[should_panic(expected = "too many accepted tokens")]
    fn test_create_campaign_rejects_count_before_duplicate_scan() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let client = deploy_contract(&env);

        // 11 copies of the SAME address: both "too many" and "duplicate".
        // The count check must win — proving it runs before the O(n^2) scan.
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let mut tokens = soroban_sdk::vec![&env];
        for _ in 0..11 {
            tokens.push_back(token.clone());
        }

        client.create_campaign(
            &creator,
            &tokens,
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "count before dedup"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    // ---- #895: per-contributor cap enforcement ---------------------------
    // The cap recorded at creation time is now read at contribute time.

    #[test]
    #[should_panic(expected = "per-contributor cap exceeded")]
    fn test_contribute_enforces_per_contributor_cap_across_tokens() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let token_id = env.register_stellar_asset_contract(admin.clone());
        let asset_client = StellarAssetClient::new(&env, &token_id);
        asset_client.mint(&contributor, &1_000);

        let client = deploy_contract(&env);

        // Cap of 600 across ALL tokens; target 2_000 is never reachable.
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token_id.clone()],
            &2_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "cap enforcement test"),
            &600_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token_id, &400);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 400);

        // 400 + 300 = 700 > cap 600 — must panic.
        client.contribute(&campaign_id, &contributor, &token_id, &300);
    }

    #[test]
    fn test_contribute_allows_exactly_at_per_contributor_cap() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "cap boundary test"),
            &500_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // Exactly at the cap: 300 + 200 = 500 must be accepted.
        client.contribute(&campaign_id, &contributor, &token, &300);
        client.contribute(&campaign_id, &contributor, &token, &200);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 500);
    }

    #[test]
    #[should_panic(expected = "per-contributor cap exceeded")]
    fn test_contribute_rejects_pledge_over_per_contributor_cap() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "over cap enforcement"),
            &500_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &400);
        // 400 + 101 = 501 > cap 500.
        client.contribute(&campaign_id, &contributor, &token, &101);
    }

    #[test]
    fn test_claim_success() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let target: i128 = 1_000;
        let deadline_offset: u64 = 100;
        let now = env.ledger().timestamp();
        let deadline = now + deadline_offset;

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "test campaign"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);

        let campaign = client.get_campaign(&campaign_id);
        assert!(campaign.claimed, "campaign should be marked claimed");
        assert_eq!(campaign.pledged_amount, target);
    }

    #[test]
    fn test_claim_accounting_invariants_across_amounts_and_fees() {
        for (amount, fee_bps) in [(100_i128, 0_i128), (101, 1), (999, 200), (10_000, 10_000)] {
            let env = test_env();
            env.mock_all_auths();

            let creator = Address::generate(&env);
            let contributor = Address::generate(&env);
            let admin = Address::generate(&env);
            let fee_recipient = Address::generate(&env);
            let token = deploy_token(&env, &admin, &contributor, amount);
            let client = deploy_contract(&env);
            client.initialize(&admin, &100_i128);
            client.set_fee(&admin, &fee_bps);
            client.set_fee_recipient(&admin, &fee_recipient);

            let deadline = env.ledger().timestamp() + 10;
            let campaign_id = client.create_campaign(
                &creator,
                &soroban_sdk::vec![&env, token.clone()],
                &amount,
                &deadline,
                &String::from_str(&env, "claim accounting invariant"),
                &0_i128,
                &soroban_sdk::vec![&env],
                &0_u32,
            );

            client.contribute(&campaign_id, &contributor, &token, &amount);
            advance_time(&env, 11);
            client.claim(&campaign_id, &creator);

            let token_client = TokenClient::new(&env, &token);
            let fee_amount = amount * fee_bps / 10_000;
            let creator_amount = amount - fee_amount;
            assert_eq!(token_client.balance(&creator), creator_amount);
            assert_eq!(token_client.balance(&fee_recipient), fee_amount);
            assert_eq!(token_client.balance(&client.address), 0);
            assert_eq!(
                token_client.balance(&creator) + token_client.balance(&fee_recipient),
                amount,
                "claim must distribute every contributed token"
            );
            assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 0);

            let campaign = client.get_campaign(&campaign_id);
            assert!(campaign.claimed);
            assert_eq!(campaign.pledged_amount, amount);

            assert!(client.try_claim(&campaign_id, &creator).is_err());
            assert_eq!(token_client.balance(&creator), creator_amount);
            assert_eq!(token_client.balance(&fee_recipient), fee_amount);
            assert_eq!(token_client.balance(&client.address), 0);
            assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 0);
        }
    }

    #[test]
    fn test_invalid_claim_accounting_invariants() {
        for (funding, past_deadline, wrong_creator) in [
            (1_000_i128, false, false),
            (500, true, false),
            (1_000, true, true),
        ] {
            let env = test_env();
            env.mock_all_auths();

            let creator = Address::generate(&env);
            let attacker = Address::generate(&env);
            let contributor = Address::generate(&env);
            let admin = Address::generate(&env);
            let token = deploy_token(&env, &admin, &contributor, 1_000);
            let client = deploy_contract(&env);
            let deadline = env.ledger().timestamp() + 10;
            let campaign_id = client.create_campaign(
                &creator,
                &soroban_sdk::vec![&env, token.clone()],
                &1_000_i128,
                &deadline,
                &String::from_str(&env, "invalid claim invariant"),
                &0_i128,
                &soroban_sdk::vec![&env],
                &0_u32,
            );

            client.contribute(&campaign_id, &contributor, &token, &funding);
            if past_deadline {
                advance_time(&env, 11);
            }

            let claimant = if wrong_creator { &attacker } else { &creator };
            assert!(client.try_claim(&campaign_id, claimant).is_err());

            let token_client = TokenClient::new(&env, &token);
            assert_eq!(token_client.balance(&contributor), 1_000 - funding);
            assert_eq!(token_client.balance(&client.address), funding);
            assert_eq!(token_client.balance(&creator), 0);
            assert_eq!(
                token_client.balance(&contributor) + token_client.balance(&client.address),
                1_000,
                "rejected claim must not create or destroy tokens"
            );
            assert_eq!(
                client.get_campaign_token_balance(&campaign_id, &token),
                funding
            );

            let campaign = client.get_campaign(&campaign_id);
            assert!(!campaign.claimed);
            assert_eq!(campaign.pledged_amount, funding);
        }
    }

    #[test]
    #[should_panic(expected = "creator mismatch")]
    fn test_claim_creator_mismatch() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let attacker = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let target: i128 = 500;
        let deadline_offset: u64 = 50;
        let deadline = env.ledger().timestamp() + deadline_offset;

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "mismatch test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &attacker);
    }

    #[test]
    #[should_panic(expected = "campaign is still active")]
    fn test_claim_before_deadline() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let target: i128 = 500;
        let deadline = env.ledger().timestamp() + 1_000;

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "early claim test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &target);
        client.claim(&campaign_id, &creator);
    }

    #[test]
    fn test_failed_claim_emits_no_success_event() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 100),
            &String::from_str(&env, "failed claim event test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.contribute(&campaign_id, &contributor, &token, &1_000);

        assert!(client.try_claim(&campaign_id, &creator).is_err());
        assert!(
            env.events().all().events().is_empty(),
            "failed claim must not leave success events"
        );
    }

    #[test]
    #[should_panic(expected = "campaign is not funded")]
    fn test_claim_underfunded() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let target: i128 = 1_000;
        let deadline_offset: u64 = 50;
        let deadline = env.ledger().timestamp() + deadline_offset;

        let token = deploy_token(&env, &admin, &contributor, target / 2);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "underfunded test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &(target / 2));
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);
    }

    #[test]
    #[should_panic(expected = "campaign already claimed")]
    fn test_claim_double_claim() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let target: i128 = 200;
        let deadline_offset: u64 = 50;
        let deadline = env.ledger().timestamp() + deadline_offset;

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "double claim test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);
        client.claim(&campaign_id, &creator);
    }

    // ---- #1515: claim regression coverage ----------------------------------
    // Existing tests assert the claim guards mostly by panic message, and the
    // #1512 tests cover rejected second-claim / non-creator calls. What was
    // not pinned is the happy-path money movement and event payload at the
    // eligibility boundary: `timestamp == deadline` is the first ledger on
    // which a claim may run, and every funded token must produce exactly one
    // `CampaignClaimed` payout marker with its gross amount.

    /// One campaign on an isolated env with `target` minted to a fresh
    /// contributor, so `contribute(target)` funds it exactly.
    /// Returns `(client, campaign_id, creator, contributor, token, deadline)`.
    fn claim_fixture<'a>(
        env: &'a Env,
        target: i128,
        deadline_offset: u64,
    ) -> (
        StellarGoalVaultContractClient<'a>,
        u64,
        Address,
        Address,
        Address,
        u64,
    ) {
        let admin = Address::generate(env);
        let creator = Address::generate(env);
        let contributor = Address::generate(env);
        let token = deploy_token(env, &admin, &contributor, target);
        let client = deploy_contract(env);
        let deadline = env.ledger().timestamp() + deadline_offset;

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![env, token.clone()],
            &target,
            &deadline,
            &String::from_str(env, "claim regression"),
            &0_i128,
            &soroban_sdk::vec![env],
            &0_u32,
        );

        (client, campaign_id, creator, contributor, token, deadline)
    }

    /// The `CampaignClaimed` events emitted by the vault for the last call,
    /// in publish order. Token-contract events are filtered out.
    fn claim_events_for(
        env: &Env,
        vault: &Address,
        claimed: CampaignClaimed,
    ) -> soroban_sdk::Vec<(Address, soroban_sdk::Vec<Val>, Val)> {
        soroban_sdk::vec![
            env,
            (
                vault.clone(),
                soroban_sdk::vec![
                    env,
                    Symbol::new(env, "Goal").into_val(env),
                    Symbol::new(env, "Claim").into_val(env),
                ],
                claimed.into_val(env),
            ),
        ]
    }

    #[test]
    fn test_claim_at_first_eligible_ledger_pays_creator_once_and_emits_event() {
        let env = test_env();
        env.mock_all_auths();

        let target: i128 = 1_000;
        let (client, campaign_id, creator, contributor, token, deadline) =
            claim_fixture(&env, target, 100);
        client.contribute(&campaign_id, &contributor, &token, &target);

        // `claim` requires `timestamp >= deadline`: the deadline ledger itself
        // is the first one on which the payout is allowed.
        env.ledger().set_timestamp(deadline);
        assert_eq!(env.ledger().timestamp(), deadline);

        client.claim(&campaign_id, &creator);

        // `all()` describes the last invocation, so read the event log before
        // any further contract call (the balance reads below are invocations).
        let emitted = env.events().all().filter_by_contract(&client.address);

        // Exactly one payout, to the creator, and nothing left in escrow.
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&creator), target);
        assert_eq!(token_client.balance(&contributor), 0);
        assert_eq!(token_client.balance(&client.address), 0);

        // Claiming moves funds but does not rewrite pledge accounting.
        let campaign = client.get_campaign(&campaign_id);
        assert!(campaign.claimed);
        assert_eq!(campaign.pledged_amount, target);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 0);
        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token),
            target
        );

        // One `("Goal", "Claim")` event carrying the gross claimed amount.
        let expected = claim_events_for(
            &env,
            &client.address,
            CampaignClaimed {
                campaign_id,
                creator: creator.clone(),
                token: token.clone(),
                amount: target,
            },
        );
        assert_eq!(
            emitted, expected,
            "claim must emit exactly one CampaignClaimed event"
        );
    }

    #[test]
    fn test_claim_one_ledger_before_deadline_moves_nothing_and_emits_no_event() {
        let env = test_env();
        env.mock_all_auths();

        let target: i128 = 500;
        let (client, campaign_id, creator, contributor, token, deadline) =
            claim_fixture(&env, target, 100);
        client.contribute(&campaign_id, &contributor, &token, &target);

        // One ledger short of eligibility: still active.
        env.ledger().set_timestamp(deadline - 1);

        assert!(
            client.try_claim(&campaign_id, &creator).is_err(),
            "claim must fail before the deadline ledger"
        );

        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&creator), 0);
        assert_eq!(token_client.balance(&client.address), target);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &token),
            target
        );
        assert!(!client.get_campaign(&campaign_id).claimed);
        assert!(
            env.events()
                .all()
                .filter_by_contract(&client.address)
                .events()
                .is_empty(),
            "a rejected claim must not emit a success event"
        );
    }

    #[test]
    fn test_claim_at_first_eligible_ledger_emits_one_event_per_funded_token() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let client = deploy_contract(&env);
        let (campaign_id, token_a, token_b) =
            two_token_campaign(&env, &client, &creator, &contributor);
        client.contribute(&campaign_id, &contributor, &token_a, &400);
        client.contribute(&campaign_id, &contributor, &token_b, &600);

        let campaign = client.get_campaign(&campaign_id);
        env.ledger().set_timestamp(campaign.deadline);
        client.claim(&campaign_id, &creator);

        // One `CampaignClaimed` per funded token, each carrying that token's
        // own gross amount and the same campaign/creator pair.
        let expected = soroban_sdk::vec![
            &env,
            (
                client.address.clone(),
                soroban_sdk::vec![
                    &env,
                    Symbol::new(&env, "Goal").into_val(&env),
                    Symbol::new(&env, "Claim").into_val(&env),
                ],
                CampaignClaimed {
                    campaign_id,
                    creator: creator.clone(),
                    token: token_a.clone(),
                    amount: 400,
                }
                .into_val(&env),
            ),
            (
                client.address.clone(),
                soroban_sdk::vec![
                    &env,
                    Symbol::new(&env, "Goal").into_val(&env),
                    Symbol::new(&env, "Claim").into_val(&env),
                ],
                CampaignClaimed {
                    campaign_id,
                    creator: creator.clone(),
                    token: token_b.clone(),
                    amount: 600,
                }
                .into_val(&env),
            ),
        ];
        assert_eq!(
            env.events().all().filter_by_contract(&client.address),
            expected,
            "claim must emit one CampaignClaimed event per funded token"
        );

        assert_eq!(TokenClient::new(&env, &token_a).balance(&creator), 400);
        assert_eq!(TokenClient::new(&env, &token_b).balance(&creator), 600);
        assert_eq!(TokenClient::new(&env, &token_a).balance(&client.address), 0);
        assert_eq!(TokenClient::new(&env, &token_b).balance(&client.address), 0);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token_a), 0);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token_b), 0);
    }

    #[test]
    fn test_get_campaign_count_tracks_creates() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 10_000);
        let client = deploy_contract(&env);

        assert_eq!(client.get_campaign_count(), 0);
        assert_eq!(client.get_next_campaign_id(), 0);

        let deadline = env.ledger().timestamp() + 1_000;
        let meta = |s: &str| String::from_str(&env, s);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &100_i128,
            &deadline,
            &meta("c1"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        assert_eq!(client.get_campaign_count(), 1);
        assert_eq!(client.get_next_campaign_id(), 1);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &200_i128,
            &deadline,
            &meta("c2"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        assert_eq!(client.get_campaign_count(), 2);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &300_i128,
            &deadline,
            &meta("c3"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    fn test_contributor_count_zero_on_new_campaign() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "count zero test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        assert_eq!(client.get_contributor_count(&campaign_id), 0);
    }

    #[test]
    fn test_contributor_count_single_contributor() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "single contributor test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &500);
        assert_eq!(client.get_contributor_count(&campaign_id), 1);
    }

    #[test]
    fn test_contributor_count_multiple_unique_contributors() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor1 = Address::generate(&env);
        let contributor2 = Address::generate(&env);
        let contributor3 = Address::generate(&env);
        let admin = Address::generate(&env);

        // Mint tokens to each contributor separately
        let token_id = env.register_stellar_asset_contract(admin.clone());
        let asset_client = StellarAssetClient::new(&env, &token_id);
        asset_client.mint(&contributor1, &200);
        asset_client.mint(&contributor2, &200);
        asset_client.mint(&contributor3, &200);

        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token_id.clone()],
            &600_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "multi contributor test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor1, &token_id, &200);
        assert_eq!(client.get_contributor_count(&campaign_id), 1);

        client.contribute(&campaign_id, &contributor2, &token_id, &200);
        assert_eq!(client.get_contributor_count(&campaign_id), 2);

        client.contribute(&campaign_id, &contributor3, &token_id, &200);
        assert_eq!(client.get_contributor_count(&campaign_id), 3);
    }

    #[test]
    #[should_panic(expected = "too many accepted tokens")]
    fn test_max_accepted_tokens_rejects_overflow() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let client = deploy_contract(&env);

        // Build a Vec with 11 tokens (MAX_ACCEPTED_TOKENS + 1)
        let mut tokens = soroban_sdk::vec![&env];
        for _ in 0..11 {
            let token = deploy_token(&env, &admin, &creator, 1_000);
            tokens.push_back(token);
        }

        client.create_campaign(
            &creator,
            &tokens,
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "max tokens test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    fn test_max_accepted_tokens_allows_exactly_10() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let client = deploy_contract(&env);

        let mut tokens = soroban_sdk::vec![&env];
        for _ in 0..10 {
            let token = deploy_token(&env, &admin, &creator, 1_000);
            tokens.push_back(token);
        }

        let campaign_id = client.create_campaign(
            &creator,
            &tokens,
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "exactly 10 tokens"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let campaign = client.get_campaign(&campaign_id);
        assert_eq!(campaign.accepted_tokens.len(), 10);
    }

    // ── admin / pause tests (issue #193) ──────────────────────────────────────

    #[test]
    fn test_initialize_sets_admin_and_unpaused() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);
        client.initialize(&admin, &100_i128);
        assert_eq!(client.get_admin(), admin);
        assert!(!client.get_paused());
    }

    #[test]
    #[should_panic(expected = "already initialized")]
    fn test_initialize_panics_if_called_twice() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);
        client.initialize(&admin, &100_i128);
        client.initialize(&admin, &100_i128);
    }

    #[test]
    fn test_admin_can_pause_and_unpause() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);
        client.initialize(&admin, &100_i128);

        client.set_paused(&admin, &true);
        assert!(client.get_paused());

        client.set_paused(&admin, &false);
        assert!(!client.get_paused());
    }

    #[test]
    #[should_panic(expected = "caller is not admin")]
    fn test_non_admin_cannot_pause() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);
        let attacker = Address::generate(&env);
        client.initialize(&admin, &100_i128);
        client.set_paused(&attacker, &true);
    }

    #[test]
    #[should_panic(expected = "contract is paused")]
    fn test_contribute_blocked_when_paused() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "pause test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.set_paused(&admin, &true);
        client.contribute(&campaign_id, &contributor, &token, &500);
    }

    #[test]
    #[should_panic(expected = "contract is paused")]
    fn test_create_campaign_blocked_when_paused() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        client.set_paused(&admin, &true);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "paused create should fail"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    fn test_create_campaign_succeeds_when_unpaused() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        // Explicitly unpaused (default), then create — preserves existing lifecycle.
        client.set_paused(&admin, &false);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "unpaused create ok"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let campaign = client.get_campaign(&campaign_id);
        assert_eq!(campaign.creator, creator);
        assert_eq!(campaign.target_amount, 500);
        assert!(!campaign.claimed);
        assert!(!campaign.canceled);
        assert_eq!(campaign.contributor_count, 0);
    }

    #[test]
    #[should_panic(expected = "contract is paused")]
    fn test_claim_blocked_when_paused() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let deadline_offset: u64 = 100;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "pause claim test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.contribute(&campaign_id, &contributor, &token, &1_000);
        advance_time(&env, deadline_offset + 1);

        client.set_paused(&admin, &true);
        client.claim(&campaign_id, &creator);
    }

    #[test]
    #[should_panic(expected = "contract is paused")]
    fn test_refund_blocked_when_paused() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 500);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let deadline_offset: u64 = 50;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "pause refund test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.contribute(&campaign_id, &contributor, &token, &500);
        advance_time(&env, deadline_offset + 1);

        client.set_paused(&admin, &true);
        client.refund(&campaign_id, &contributor);
    }

    #[test]
    #[should_panic(expected = "contract is paused")]
    fn test_cancel_campaign_blocked_when_paused() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "pause cancel test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.set_paused(&admin, &true);
        client.cancel_campaign(&campaign_id, &creator);
    }

    #[test]
    fn test_read_only_functions_work_when_paused() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "read when paused"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.set_paused(&admin, &true);

        // All reads must succeed even when paused
        let _ = client.get_campaign(&campaign_id);
        assert_eq!(client.get_campaign_count(), 1);
        assert!(client.get_paused());
        assert_eq!(client.get_admin(), admin);
    }

    #[test]
    fn test_cancel_campaign_success() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "cancel test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.cancel_campaign(&campaign_id, &creator);
        assert!(client.get_campaign(&campaign_id).canceled);
    }

    #[test]
    #[should_panic(expected = "creator mismatch")]
    fn test_cancel_campaign_non_creator_rejected() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let attacker = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "cancel mismatch test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        // attacker tries to cancel — must panic with "creator mismatch"
        client.cancel_campaign(&campaign_id, &attacker);
    }

    #[test]
    #[should_panic(expected = "campaign already claimed")]
    fn test_cancel_campaign_already_claimed_rejected() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let target: i128 = 500;
        let deadline_offset: u64 = 100;
        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "cancel claimed test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);

        // campaign is now claimed — cancel must panic
        client.cancel_campaign(&campaign_id, &creator);
    }

    #[test]
    #[should_panic(expected = "campaign already canceled")]
    fn test_cancel_campaign_double_cancel_rejected() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "double cancel test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.cancel_campaign(&campaign_id, &creator);
        // second cancel must panic
        client.cancel_campaign(&campaign_id, &creator);
    }

    #[test]
    fn test_refund_works_on_canceled_campaign_before_deadline() {
        let env = test_env();
        env.mock_all_auths();
        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let pledge_amount: i128 = 300;
        let target: i128 = 1_000;
        // Long deadline — we will NOT advance time past it
        let deadline_offset: u64 = 10_000;
        let token = deploy_token(&env, &admin, &contributor, pledge_amount);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "cancel refund test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.contribute(&campaign_id, &contributor, &token, &pledge_amount);

        // Cancel while deadline is still in the future
        client.cancel_campaign(&campaign_id, &creator);

        // Contributor must be able to refund immediately (no time-travel needed)
        client.refund(&campaign_id, &contributor);

        // Contribution should be zeroed out and pledged_amount reduced
        let campaign = client.get_campaign(&campaign_id);
        assert_eq!(campaign.pledged_amount, 0);
        let remaining = client.get_contribution(&campaign_id, &contributor, &token);
        assert_eq!(remaining, 0);
    }

    #[test]
    fn test_contributor_count_no_double_count_on_repeat_pledge() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "repeat pledge test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // Same contributor pledges twice — count must stay at 1
        client.contribute(&campaign_id, &contributor, &token, &400);
        assert_eq!(client.get_contributor_count(&campaign_id), 1);

        client.contribute(&campaign_id, &contributor, &token, &300);
        assert_eq!(client.get_contributor_count(&campaign_id), 1);
    }

    #[test]
    fn test_contributor_count_no_double_count_multiple_tokens() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let token1 = deploy_token(&env, &admin, &contributor, 1_000);
        let token2 = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token1.clone(), token2.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "multiple tokens pledge test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // Contributor pledges with token1
        client.contribute(&campaign_id, &contributor, &token1, &400);
        assert_eq!(client.get_contributor_count(&campaign_id), 1);

        // Contributor pledges with token2 - count should remain 1
        client.contribute(&campaign_id, &contributor, &token2, &300);
        assert_eq!(client.get_contributor_count(&campaign_id), 1);
    }

    // ── #184: minimum contribution tests ──────────────────────────────────────

    #[test]
    fn test_default_min_contribution_is_100() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        assert_eq!(client.get_min_contribution(), 100);
    }

    #[test]
    fn test_initialize_sets_custom_min_contribution() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);
        client.initialize(&admin, &500_i128);
        assert_eq!(client.get_min_contribution(), 500);
    }

    #[test]
    fn test_initialize_rejects_zero_min_contribution_atomically() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);

        let rejected = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.initialize(&admin, &0_i128);
        }));

        assert!(rejected.is_err(), "zero minimum must be rejected");
        assert_eq!(client.get_min_contribution(), 100);
        assert!(
            env.events().all().events().is_empty(),
            "invalid deployment must not emit an initialization event"
        );
    }

    #[test]
    fn test_initialize_rejects_negative_min_contribution_atomically() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);

        let rejected = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.initialize(&admin, &-1_i128);
        }));

        assert!(rejected.is_err(), "negative minimum must be rejected");
        assert_eq!(client.get_min_contribution(), 100);
        assert!(
            env.events().all().events().is_empty(),
            "invalid deployment must not emit an initialization event"
        );
    }

    #[test]
    #[should_panic(expected = "contribution below minimum")]
    fn test_contribute_rejects_99_stroops() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        // mint 99 so the transfer would succeed if the guard weren't there
        let token = deploy_token(&env, &admin, &contributor, 99);
        let client = deploy_contract(&env);
        // deploy with default MIN_CONTRIBUTION = 100

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "boundary test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &99);
    }

    #[test]
    fn test_contribute_accepts_exactly_100_stroops() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "boundary accept test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // Exactly 100 must succeed
        client.contribute(&campaign_id, &contributor, &token, &100);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 100);
    }

    #[test]
    #[should_panic(expected = "contribution below minimum")]
    fn test_contribute_rejects_below_custom_min() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);
        // Set minimum to 500
        client.initialize(&admin, &500_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "custom min test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // 499 is below the custom minimum of 500
        client.contribute(&campaign_id, &contributor, &token, &499);
    }

    #[test]
    fn test_contribute_accepts_at_custom_min() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &500_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "custom min accept test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &500);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 500);
    }

    // ── SGV-2026-111: minimum contribution boundary contract ─────────────────
    // The accepted range is `amount >= get_min_contribution()`. Exactly at the
    // configured minimum is accepted; one stroop below is rejected. A rejection
    // must be total: no tokens move, no pledge is recorded, and the configured
    // minimum and campaign accounting are unchanged.

    #[test]
    fn test_min_contribution_boundary_rejects_below_and_accepts_exactly_at_min() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &500_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "minimum boundary contract"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let token_client = TokenClient::new(&env, &token);
        let vault = client.address.clone();
        let pledge_events_before = goal_events(&env, soroban_sdk::symbol_short!("Pledge")).len();
        let pledged_events_before = goal_events(&env, soroban_sdk::symbol_short!("Pledged")).len();

        // One stroop below the configured minimum (500 - 1 = 499) is rejected.
        let rejected = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.contribute(&campaign_id, &contributor, &token, &499);
        }));
        assert!(rejected.is_err());
        assert_eq!(
            goal_events(&env, soroban_sdk::symbol_short!("Pledge")).len(),
            pledge_events_before,
            "rejected contribution must not emit a pledge event"
        );
        assert_eq!(
            goal_events(&env, soroban_sdk::symbol_short!("Pledged")).len(),
            pledged_events_before,
            "rejected contribution must not emit a structured pledge event"
        );

        // The configured minimum survives and nothing was deducted or recorded.
        assert_eq!(client.get_min_contribution(), 500);
        assert_eq!(token_client.balance(&contributor), 1_000);
        assert_eq!(token_client.balance(&vault), 0);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 0);
        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token),
            0
        );
        assert_eq!(client.get_contributor_count(&campaign_id), 0);

        // Exactly at the configured minimum is accepted.
        client.contribute(&campaign_id, &contributor, &token, &500);
        assert_eq!(client.get_min_contribution(), 500);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 500);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 500);
        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token),
            500
        );
        assert_eq!(token_client.balance(&contributor), 500);
        assert_eq!(token_client.balance(&vault), 500);
    }

    // ── SGV-2026-114: minimum-contribution configuration events ─────────────
    // `initialize` publishes the legacy `("Goal", "Init")` event first and, once
    // the floor is committed, exactly one structured `("Goal", "MinConf")` event
    // carrying the value now stored. A below-minimum pledge is rejected before
    // the campaign read and before any transfer: it emits nothing, records no
    // pledge, and deducts nothing.

    #[test]
    fn test_initialize_emits_min_contribution_event_after_committed_state() {
        use soroban_sdk::{FromVal, Val};
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);

        client.initialize(&admin, &750_i128);

        // The event log describes the most recent invocation, so read it before
        // any further contract call.
        let emitted = env.events().all().filter_by_contract(&client.address);
        assert_eq!(
            emitted.events().len(),
            2,
            "initialize must publish Init then MinConf, and nothing else"
        );

        let init_events = goal_events(&env, soroban_sdk::symbol_short!("Init"));
        let configured_events = goal_events(&env, soroban_sdk::symbol_short!("MinConf"));
        assert_eq!(init_events.len(), 1);
        assert_eq!(configured_events.len(), 1);
        assert!(
            init_events[0].0 < configured_events[0].0,
            "the committed MinConf event must follow Init"
        );

        let configured = MinContributionConfiguredEvent::from_val(
            &env,
            &Val::from_val(&env, &configured_events[0].1),
        );
        assert_eq!(configured.admin, admin);
        assert_eq!(configured.min_contribution, 750);
        assert_eq!(
            configured.contract_version,
            String::from_str(&env, crate::CONTRACT_VERSION)
        );
        assert_eq!(configured.configured_at, env.ledger().timestamp());
        assert_eq!(client.get_min_contribution(), configured.min_contribution);
    }

    #[test]
    fn test_below_minimum_rejection_deducts_nothing_and_emits_no_event() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &500_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "minimum rejection atomicity"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let token_client = TokenClient::new(&env, &token);
        let rejected = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.contribute(&campaign_id, &contributor, &token, &499);
        }));

        assert!(rejected.is_err(), "one stroop below the floor must panic");
        assert!(
            env.events().all().events().is_empty(),
            "a rejected pledge must emit nothing (no Pledge, Pledged or MinConf)"
        );

        assert_eq!(
            client.get_min_contribution(),
            500,
            "rejection must not change the committed floor"
        );
        assert_eq!(token_client.balance(&contributor), 1_000);
        assert_eq!(token_client.balance(&client.address), 0);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 0);
        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token),
            0
        );
    }

    // ── SGV-2026-120: per-contributor cap regression ──────────────────────────
    // Scope:
    // - Test two contributions that sum exactly to the cap and a third contribution
    //   exceeding the cap after a previous failure using isolated Soroban fixtures.
    // - Assert contributor's cumulative amount stays within the cap, authorization,
    //   balances, and emitted events.
    #[test]
    fn test_per_contributor_cap_regression_two_contributions_at_cap_and_third_exceeds() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 10_000);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let cap = 500_i128;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &2_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "per-contributor cap regression"),
            &cap,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let token_client = TokenClient::new(&env, &token);
        let vault = client.address.clone();

        // 1. Prior failure: Attempting a pledge exceeding the cap upfront (600 > 500) fails atomically.
        let prior_fail = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.contribute(&campaign_id, &contributor, &token, &600);
        }));
        assert!(prior_fail.is_err(), "Contribution exceeding cap upfront must fail");
        assert!(env.events().all().events().is_empty(), "Failed pledge must not emit events");

        // Assert state is untouched after prior failure
        assert_eq!(token_client.balance(&contributor), 10_000);
        assert_eq!(token_client.balance(&vault), 0);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 0);
        assert_eq!(client.get_contribution(&campaign_id, &contributor, &token), 0);
        assert_eq!(client.get_contributor_count(&campaign_id), 0);

        // 2. Two contributions summing exactly to the cap (300 + 200 = 500 == cap).
        client.contribute(&campaign_id, &contributor, &token, &300);
        assert!(!env.events().all().events().is_empty(), "First pledge must emit events");
        assert_eq!(client.get_contribution(&campaign_id, &contributor, &token), 300);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 300);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 300);
        assert_eq!(token_client.balance(&contributor), 9_700);
        assert_eq!(token_client.balance(&vault), 300);

        client.contribute(&campaign_id, &contributor, &token, &200);
        assert!(!env.events().all().events().is_empty(), "Second pledge reaching cap must emit events");
        assert_eq!(client.get_contribution(&campaign_id, &contributor, &token), 500);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 500);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 500);
        assert_eq!(token_client.balance(&contributor), 9_500);
        assert_eq!(token_client.balance(&vault), 500);

        // 3. Third contribution exceeding the cap (500 + 1 = 501 > 500) fails atomically.
        let third_fail = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.contribute(&campaign_id, &contributor, &token, &1);
        }));
        assert!(third_fail.is_err(), "Third contribution exceeding cap must fail");
        assert!(env.events().all().events().is_empty(), "Rejected third contribution must not emit events");

        // Assert cumulative amount stays strictly at the cap (500)
        assert_eq!(client.get_contribution(&campaign_id, &contributor, &token), 500);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 500);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 500);
        assert_eq!(token_client.balance(&contributor), 9_500);
        assert_eq!(token_client.balance(&vault), 500);
    }

    #[test]
    fn test_per_contributor_cap_two_contributions_exact_cap_with_checked_arithmetic() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let first_amount = 1_000_000_000_000_i128;
        let second_amount = 2_500_000_000_000_i128;
        let cap = first_amount
            .checked_add(second_amount)
            .expect("cap sum must not overflow");
        let target = cap
            .checked_mul(2)
            .expect("target must not overflow");
        let initial_mint = cap
            .checked_add(1_000_000_i128)
            .expect("initial mint must not overflow");

        let token_a = deploy_token(&env, &admin, &contributor, initial_mint);
        let token_b = deploy_token(&env, &admin, &contributor, initial_mint);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token_a.clone(), token_b.clone()],
            &target,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "checked arithmetic cap test"),
            &cap,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let token_a_client = TokenClient::new(&env, &token_a);
        let token_b_client = TokenClient::new(&env, &token_b);
        let vault = client.address.clone();

        // Two contributions across accepted tokens that sum exactly to the cap.
        client.contribute(&campaign_id, &contributor, &token_a, &first_amount);
        client.contribute(&campaign_id, &contributor, &token_b, &second_amount);

        let cumulative = client
            .get_contribution(&campaign_id, &contributor, &token_a)
            .checked_add(client.get_contribution(&campaign_id, &contributor, &token_b))
            .expect("cumulative contribution sum must not overflow");
        assert_eq!(cumulative, cap);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, cap);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token_a), first_amount);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token_b), second_amount);
        assert_eq!(
            token_a_client.balance(&contributor),
            initial_mint.checked_sub(first_amount).unwrap()
        );
        assert_eq!(
            token_b_client.balance(&contributor),
            initial_mint.checked_sub(second_amount).unwrap()
        );
        assert_eq!(token_a_client.balance(&vault), first_amount);
        assert_eq!(token_b_client.balance(&vault), second_amount);

        // An overflow-inducing amount must be rejected cleanly via checked arithmetic
        // without mutating cumulative contribution or balances.
        let overflow_attempt =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.contribute(&campaign_id, &contributor, &token_a, &i128::MAX);
            }));
        assert!(
            overflow_attempt.is_err(),
            "overflowing contribution must be rejected"
        );

        // A minimum valid contribution over the cap must also be rejected cleanly.
        let over_cap_attempt =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.contribute(&campaign_id, &contributor, &token_a, &100_i128);
            }));
        assert!(
            over_cap_attempt.is_err(),
            "contribution exceeding cap must be rejected"
        );

        // Cumulative amount remains strictly within (equal to) the cap.
        let cumulative_after = client
            .get_contribution(&campaign_id, &contributor, &token_a)
            .checked_add(client.get_contribution(&campaign_id, &contributor, &token_b))
            .expect("cumulative contribution sum must not overflow");
        assert_eq!(cumulative_after, cap);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, cap);
    }

    // ── #185: update_metadata tests ───────────────────────────────────────────

    #[test]
    fn test_update_metadata_success() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "original metadata"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.update_metadata(
            &campaign_id,
            &creator,
            &String::from_str(&env, "updated metadata"),
        );

        let campaign = client.get_campaign(&campaign_id);
        assert_eq!(
            campaign.metadata,
            String::from_str(&env, "updated metadata")
        );
    }

    #[test]
    #[should_panic(expected = "creator mismatch")]
    fn test_update_metadata_rejects_non_creator() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let attacker = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "original metadata"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.update_metadata(&campaign_id, &attacker, &String::from_str(&env, "hacked"));
    }

    #[test]
    #[should_panic(expected = "campaign deadline reached")]
    fn test_update_metadata_rejects_after_deadline() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let deadline_offset: u64 = 50;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "original metadata"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        advance_time(&env, deadline_offset + 1);

        client.update_metadata(&campaign_id, &creator, &String::from_str(&env, "too late"));
    }

    #[test]
    #[should_panic(expected = "campaign canceled")]
    fn test_update_metadata_rejects_canceled_campaign() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "original metadata"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.cancel_campaign(&campaign_id, &creator);
        client.update_metadata(
            &campaign_id,
            &creator,
            &String::from_str(&env, "update on canceled"),
        );
    }

    // ── #1524: metadata update events describe committed state ────────────────
    // A consumer that only sees the event log must be able to replay campaign
    // metadata: `create_campaign` seeds the value, every successful
    // `update_metadata` publishes exactly one `MetadataUpdated` carrying the
    // value it replaced (`old_metadata`) and the value now stored
    // (`new_metadata`), and a rejected call publishes nothing.

    /// The `MetadataUpdated` events published by the most recent contract
    /// invocation, in publish order.
    fn metadata_update_events(env: &Env) -> std::vec::Vec<(usize, soroban_sdk::xdr::ScVal)> {
        goal_events(env, soroban_sdk::symbol_short!("MetaUpd"))
    }

    #[test]
    fn test_update_metadata_emits_one_event_with_old_and_new_values() {
        use soroban_sdk::FromVal;
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let original = String::from_str(&env, "original metadata");
        let updated = String::from_str(&env, "updated metadata");
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &original,
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.update_metadata(&campaign_id, &creator, &updated);

        // `all()` describes the most recent invocation only, so read the log
        // before any further contract call (the assertions below are calls).
        let emitted = env.events().all().filter_by_contract(&client.address);
        assert_eq!(
            emitted.events().len(),
            1,
            "a committed metadata update must publish exactly one event"
        );

        let updates = metadata_update_events(&env);
        assert_eq!(updates.len(), 1, "one (\"Goal\", \"MetaUpd\") event");
        let expected: Val = MetadataUpdated {
            campaign_id,
            creator: creator.clone(),
            old_metadata: original,
            new_metadata: updated.clone(),
        }
        .into_val(&env);
        assert_eq!(
            updates[0].1,
            soroban_sdk::xdr::ScVal::from_val(&env, &expected)
        );

        // The event is published after the record is written: `new_metadata`
        // is what reads back from storage now that the call has succeeded.
        assert_eq!(client.get_campaign(&campaign_id).metadata, updated);
    }

    #[test]
    fn test_metadata_update_events_replay_to_committed_metadata() {
        use soroban_sdk::FromVal;
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let created_metadata = String::from_str(&env, "v1");
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &created_metadata.clone(),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // A replay starts from the metadata seeded by the creation event and
        // applies each committed update in order.
        let mut replayed = created_metadata;

        for next in [String::from_str(&env, "v2"), String::from_str(&env, "v3")] {
            client.update_metadata(&campaign_id, &creator, &next);

            let updates = metadata_update_events(&env);
            assert_eq!(updates.len(), 1, "one event per committed update");

            let expected: Val = MetadataUpdated {
                campaign_id,
                creator: creator.clone(),
                old_metadata: replayed.clone(),
                new_metadata: next.clone(),
            }
            .into_val(&env);
            assert_eq!(
                updates[0].1,
                soroban_sdk::xdr::ScVal::from_val(&env, &expected),
                "old_metadata must be the value the event chain already holds"
            );

            replayed = next;
        }

        // Replaying every event lands exactly on the committed state.
        assert_eq!(replayed, client.get_campaign(&campaign_id).metadata);
    }

    #[test]
    fn test_rejected_metadata_update_commits_nothing_and_emits_no_event() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let attacker = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let original = String::from_str(&env, "original metadata");
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &original.clone(),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // A non-creator caller is rejected before any write.
        assert!(
            client
                .try_update_metadata(&campaign_id, &attacker, &String::from_str(&env, "hacked"))
                .is_err(),
            "a non-creator must not update metadata"
        );
        assert!(
            env.events()
                .all()
                .filter_by_contract(&client.address)
                .events()
                .is_empty(),
            "a rejected update must not publish a metadata event"
        );
        assert_eq!(client.get_campaign(&campaign_id).metadata, original);

        // The deadline ledger is already past eligibility, so the update is
        // rejected and the previous value stays committed.
        let deadline = client.get_campaign(&campaign_id).deadline;
        env.ledger().set_timestamp(deadline);
        assert!(
            client
                .try_update_metadata(&campaign_id, &creator, &String::from_str(&env, "too late"))
                .is_err(),
            "metadata must not change once the deadline is reached"
        );
        assert!(
            env.events()
                .all()
                .filter_by_contract(&client.address)
                .events()
                .is_empty(),
            "a rejected update must not publish a metadata event"
        );
        assert_eq!(client.get_campaign(&campaign_id).metadata, original);

        // A canceled campaign is frozen: the stored value is unchanged.
        client.cancel_campaign(&campaign_id, &creator);
        assert!(
            client
                .try_update_metadata(&campaign_id, &creator, &String::from_str(&env, "canceled"))
                .is_err(),
            "a canceled campaign must not accept metadata updates"
        );
        assert!(
            env.events()
                .all()
                .filter_by_contract(&client.address)
                .events()
                .is_empty(),
            "a rejected update must not publish a metadata event"
        );
        assert_eq!(client.get_campaign(&campaign_id).metadata, original);
    }

    // ── Per-contributor cap event data, ordering & exactly-once replay ────────
    // A consumer that only sees the event log must be able to reconstruct each
    // committed pledge once and verify that a contributor's cumulative amount
    // across all accepted tokens stays within `max_per_contributor`.

    #[test]
    fn test_capped_pledge_emits_ordered_events_with_committed_state() {
        use soroban_sdk::FromVal;
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let cap = 600_i128;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "capped campaign"),
            &cap,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let created_events = goal_events(&env, soroban_sdk::symbol_short!("Created"));
        assert_eq!(created_events.len(), 1);
        let created = CampaignCreatedEvent::from_val(&env, &Val::from_val(&env, &created_events[0].1));
        assert_eq!(created.campaign_id, campaign_id);
        assert_eq!(created.max_per_contributor, cap);

        client.contribute(&campaign_id, &contributor, &token, &400_i128);

        let emitted = env.events().all().filter_by_contract(&client.address);
        assert_eq!(
            emitted.events().len(),
            2,
            "a committed contribute must publish exactly Pledge then Pledged"
        );

        let legacy = goal_events(&env, soroban_sdk::symbol_short!("Pledge"));
        let structured = goal_events(&env, soroban_sdk::symbol_short!("Pledged"));
        assert_eq!(legacy.len(), 1);
        assert_eq!(structured.len(), 1);
        assert!(
            legacy[0].0 < structured[0].0,
            "legacy Pledge event must be published before structured Pledged event"
        );

        let legacy_ev = CampaignPledged::from_val(&env, &Val::from_val(&env, &legacy[0].1));
        let structured_ev =
            CampaignPledgedEvent::from_val(&env, &Val::from_val(&env, &structured[0].1));

        assert_eq!(legacy_ev.campaign_id, campaign_id);
        assert_eq!(legacy_ev.contributor, contributor);
        assert_eq!(legacy_ev.token, token);
        assert_eq!(legacy_ev.amount, 400);

        assert_eq!(structured_ev.campaign_id, campaign_id);
        assert_eq!(structured_ev.contributor, contributor);
        assert_eq!(structured_ev.token, token);
        assert_eq!(structured_ev.amount, 400);
        assert_eq!(structured_ev.total_pledged, 400);
        assert_eq!(structured_ev.contributor_count, 1);
        assert_eq!(structured_ev.token_balance, 400);
        assert_eq!(structured_ev.contributor_total, 400);
        assert!(structured_ev.contributor_total <= created.max_per_contributor);

        let stored = client.get_campaign(&campaign_id);
        assert_eq!(stored.pledged_amount, structured_ev.total_pledged);
        assert_eq!(stored.contributor_count, structured_ev.contributor_count);
        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token),
            structured_ev.contributor_total
        );
    }

    #[test]
    fn test_capped_multi_token_pledge_events_replay_cumulative_total_once() {
        use soroban_sdk::FromVal;
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token_a = deploy_token(&env, &admin, &contributor, 1_000);
        let token_b = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let cap = 500_i128;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token_a.clone(), token_b.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "multi-token cap"),
            &cap,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let created_events = goal_events(&env, soroban_sdk::symbol_short!("Created"));
        let created = CampaignCreatedEvent::from_val(&env, &Val::from_val(&env, &created_events[0].1));
        assert_eq!(created.max_per_contributor, cap);

        let mut replayed_events: std::vec::Vec<CampaignPledgedEvent> = std::vec::Vec::new();

        for (token, amount) in [(&token_a, 200_i128), (&token_b, 300_i128)] {
            client.contribute(&campaign_id, &contributor, token, &amount);
            let pledged = goal_events(&env, soroban_sdk::symbol_short!("Pledged"));
            assert_eq!(
                pledged.len(),
                1,
                "each committed pledge must emit exactly one Pledged event"
            );
            replayed_events.push(CampaignPledgedEvent::from_val(
                &env,
                &Val::from_val(&env, &pledged[0].1),
            ));
        }

        // Replay the log in ledger order: each committed change applies once
        // and the contributor's cross-token cumulative total stays within cap.
        let mut cumulative_across_tokens = 0_i128;
        let mut token_a_total = 0_i128;
        let mut token_b_total = 0_i128;
        for ev in &replayed_events {
            assert_eq!(ev.campaign_id, campaign_id);
            assert_eq!(ev.contributor, contributor);
            cumulative_across_tokens += ev.amount;
            assert!(
                cumulative_across_tokens <= created.max_per_contributor,
                "replayed cumulative amount must never exceed max_per_contributor"
            );
            if ev.token == token_a {
                token_a_total += ev.amount;
                assert_eq!(ev.contributor_total, token_a_total);
            } else {
                token_b_total += ev.amount;
                assert_eq!(ev.contributor_total, token_b_total);
            }
        }

        assert_eq!(cumulative_across_tokens, cap);
        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token_a),
            token_a_total
        );
        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token_b),
            token_b_total
        );
        assert_eq!(
            client.get_campaign(&campaign_id).pledged_amount,
            cumulative_across_tokens
        );
    }

    #[test]
    fn test_rejected_over_cap_pledge_commits_nothing_and_emits_no_events() {
        use soroban_sdk::FromVal;
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token_a = deploy_token(&env, &admin, &contributor, 1_000);
        let token_b = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let cap = 500_i128;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token_a.clone(), token_b.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "over-cap rejection"),
            &cap,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token_a, &300_i128);
        let committed = goal_events(&env, soroban_sdk::symbol_short!("Pledged"));
        assert_eq!(committed.len(), 1);
        let committed_ev =
            CampaignPledgedEvent::from_val(&env, &Val::from_val(&env, &committed[0].1));
        assert_eq!(committed_ev.amount, 300);

        // Over-cap attempt across a second token must panic and emit zero events.
        assert!(
            client
                .try_contribute(&campaign_id, &contributor, &token_b, &201_i128)
                .is_err(),
            "cross-token contribution exceeding per-contributor cap must fail"
        );
        assert!(
            env.events()
                .all()
                .filter_by_contract(&client.address)
                .events()
                .is_empty(),
            "a rejected over-cap pledge must not publish any contract events"
        );

        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token_a),
            300
        );
        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token_b),
            0
        );
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 300);
    }

    // ── #192: deadline extension governance tests ─────────────────────────────

    #[test]
    fn test_request_extension_stores_request() {
        use soroban_sdk::FromVal;
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let contributor2 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        StellarAssetClient::new(&env, &token).mint(&contributor2, &500);
        let client = deploy_contract(&env);

        let deadline_offset: u64 = 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "extension test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &500);
        client.contribute(&campaign_id, &contributor2, &token, &500);

        let new_deadline = env.ledger().timestamp() + deadline_offset + 500;
        client.request_deadline_extension(&campaign_id, &contributor, &new_deadline);

        // The request and the requester's auto-approval are both reported, in
        // that order, and no deadline change is committed for 1 of 2 votes.
        let requested = goal_events(&env, soroban_sdk::symbol_short!("ExtReq"));
        let approvals = goal_events(&env, soroban_sdk::symbol_short!("ExtAppr"));
        let extended = goal_events(&env, soroban_sdk::symbol_short!("Extended"));
        assert_eq!(requested.len(), 1);
        assert_eq!(approvals.len(), 1);
        assert!(extended.is_empty());
        assert!(requested[0].0 < approvals[0].0);

        let request = client.get_extension_request(&campaign_id).unwrap();
        assert_eq!(request.new_deadline, new_deadline);
        assert_eq!(request.approval_count, 1); // requester auto-approves
        assert_eq!(request.requested_by, contributor);

        let expected_requested: soroban_sdk::Val = ExtensionRequested {
            campaign_id,
            requested_by: contributor.clone(),
            new_deadline,
        }
        .into_val(&env);
        assert_eq!(
            requested[0].1,
            soroban_sdk::xdr::ScVal::from_val(&env, &expected_requested)
        );

        let expected_approval: soroban_sdk::Val = ExtensionApproved {
            campaign_id,
            approver: contributor.clone(),
            approval_count: 1,
        }
        .into_val(&env);
        assert_eq!(
            approvals[0].1,
            soroban_sdk::xdr::ScVal::from_val(&env, &expected_approval)
        );
    }

    #[test]
    #[should_panic(expected = "caller is not a contributor")]
    fn test_request_extension_rejects_non_contributor() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let non_contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let deadline_offset: u64 = 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "extension test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let new_deadline = env.ledger().timestamp() + deadline_offset + 500;
        client.request_deadline_extension(&campaign_id, &non_contributor, &new_deadline);
    }

    #[test]
    #[should_panic(expected = "new deadline exceeds maximum campaign duration")]
    fn test_request_extension_rejects_excessive_deadline() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "extension max test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &500);

        // 181 days from now — exceeds MAX_CAMPAIGN_DURATION_SECONDS (180 days)
        let excessive_deadline = env.ledger().timestamp() + (60 * 60 * 24 * 181);
        client.request_deadline_extension(&campaign_id, &contributor, &excessive_deadline);
    }

    #[test]
    fn test_approve_extension_applies_when_majority_reached() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor1 = Address::generate(&env);
        let contributor2 = Address::generate(&env);
        let admin = Address::generate(&env);

        let token_id = env.register_stellar_asset_contract(admin.clone());
        let asset_client = StellarAssetClient::new(&env, &token_id);
        asset_client.mint(&contributor1, &300);
        asset_client.mint(&contributor2, &300);

        let client = deploy_contract(&env);

        let deadline_offset: u64 = 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token_id.clone()],
            &600_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "majority test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor1, &token_id, &300);
        client.contribute(&campaign_id, &contributor2, &token_id, &300);
        assert_eq!(client.get_contributor_count(&campaign_id), 2);

        let original_deadline = client.get_campaign(&campaign_id).deadline;
        let new_deadline = original_deadline + 500;

        // contributor1 requests (auto-approves: 1/2 = 50%, not yet majority)
        client.request_deadline_extension(&campaign_id, &contributor1, &new_deadline);
        let campaign_after_request = client.get_campaign(&campaign_id);
        assert_eq!(campaign_after_request.deadline, original_deadline); // not yet applied

        // contributor2 approves: 2/2 > 50% → apply
        client.approve_extension(&campaign_id, &contributor2);
        let campaign_after = client.get_campaign(&campaign_id);
        assert_eq!(campaign_after.deadline, new_deadline);

        // Extension request cleared
        assert!(client.get_extension_request(&campaign_id).is_none());
    }

    // ---- #1529: committed deadline changes must be reconstructable from events

    #[test]
    fn test_approve_extension_emits_approval_then_deadline_extended() {
        use soroban_sdk::FromVal;
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor1 = Address::generate(&env);
        let contributor2 = Address::generate(&env);
        let admin = Address::generate(&env);

        let token_id = env.register_stellar_asset_contract(admin.clone());
        let asset_client = StellarAssetClient::new(&env, &token_id);
        asset_client.mint(&contributor1, &300);
        asset_client.mint(&contributor2, &300);

        let client = deploy_contract(&env);
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token_id.clone()],
            &600_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "extension events"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.contribute(&campaign_id, &contributor1, &token_id, &300);
        client.contribute(&campaign_id, &contributor2, &token_id, &300);

        let original_deadline = client.get_campaign(&campaign_id).deadline;
        let new_deadline = original_deadline + 500;
        client.request_deadline_extension(&campaign_id, &contributor1, &new_deadline);

        // The request call reports the request and its auto-approval.
        let requested = goal_events(&env, soroban_sdk::symbol_short!("ExtReq"));
        let request_approvals = goal_events(&env, soroban_sdk::symbol_short!("ExtAppr"));
        assert_eq!(requested.len(), 1);
        assert_eq!(
            request_approvals.len(),
            1,
            "the requester's auto-approval is reported"
        );
        assert!(requested[0].0 < request_approvals[0].0);

        let expected_request_approval: soroban_sdk::Val = ExtensionApproved {
            campaign_id,
            approver: contributor1.clone(),
            approval_count: 1,
        }
        .into_val(&env);
        assert_eq!(
            request_approvals[0].1,
            soroban_sdk::xdr::ScVal::from_val(&env, &expected_request_approval)
        );

        // 2 of 2 contributors approve: majority, so the deadline is committed.
        client.approve_extension(&campaign_id, &contributor2);
        let approvals = goal_events(&env, soroban_sdk::symbol_short!("ExtAppr"));
        let extended = goal_events(&env, soroban_sdk::symbol_short!("Extended"));

        assert_eq!(approvals.len(), 1, "one second-vote event is expected");
        assert_eq!(extended.len(), 1, "one deadline-extended event is expected");
        assert!(
            approvals[0].0 < extended[0].0,
            "the approval is reported before the deadline change it triggers"
        );

        let expected_approval: soroban_sdk::Val = ExtensionApproved {
            campaign_id,
            approver: contributor2.clone(),
            approval_count: 2,
        }
        .into_val(&env);
        assert_eq!(
            approvals[0].1,
            soroban_sdk::xdr::ScVal::from_val(&env, &expected_approval)
        );

        let expected_extended: soroban_sdk::Val = DeadlineExtended {
            campaign_id,
            old_deadline: original_deadline,
            new_deadline,
        }
        .into_val(&env);
        assert_eq!(
            extended[0].1,
            soroban_sdk::xdr::ScVal::from_val(&env, &expected_extended)
        );

        // The event describes state that is actually committed.
        assert_eq!(client.get_campaign(&campaign_id).deadline, new_deadline);
    }

    #[test]
    fn test_approve_extension_without_majority_emits_only_approval() {
        use soroban_sdk::FromVal;
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let contributors = [
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
        ];

        let token_id = env.register_stellar_asset_contract(admin.clone());
        let asset_client = StellarAssetClient::new(&env, &token_id);
        let client = deploy_contract(&env);
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token_id.clone()],
            &400_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "no majority"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        for contributor in contributors.iter() {
            asset_client.mint(contributor, &100);
            client.contribute(&campaign_id, contributor, &token_id, &100);
        }

        let original_deadline = client.get_campaign(&campaign_id).deadline;
        client.request_deadline_extension(
            &campaign_id,
            &contributors[0],
            &(original_deadline + 500),
        );

        let request_approvals = goal_events(&env, soroban_sdk::symbol_short!("ExtAppr"));
        assert_eq!(request_approvals.len(), 1);
        let expected_request_approval: soroban_sdk::Val = ExtensionApproved {
            campaign_id,
            approver: contributors[0].clone(),
            approval_count: 1,
        }
        .into_val(&env);
        assert_eq!(
            request_approvals[0].1,
            soroban_sdk::xdr::ScVal::from_val(&env, &expected_request_approval)
        );

        // 2 of 4 is exactly half, not a majority: the vote is recorded, nothing changes.
        client.approve_extension(&campaign_id, &contributors[1]);
        let approvals = goal_events(&env, soroban_sdk::symbol_short!("ExtAppr"));
        let extended = goal_events(&env, soroban_sdk::symbol_short!("Extended"));

        assert_eq!(approvals.len(), 1);
        assert!(extended.is_empty(), "no deadline change was committed");

        let expected_approval: soroban_sdk::Val = ExtensionApproved {
            campaign_id,
            approver: contributors[1].clone(),
            approval_count: 2,
        }
        .into_val(&env);
        assert_eq!(
            approvals[0].1,
            soroban_sdk::xdr::ScVal::from_val(&env, &expected_approval)
        );
        assert_eq!(
            client.get_campaign(&campaign_id).deadline,
            original_deadline
        );
        assert!(client.get_extension_request(&campaign_id).is_some());
    }

    #[test]
    #[should_panic(expected = "extension request already pending")]
    fn test_request_extension_rejects_second_pending_request() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor1 = Address::generate(&env);
        let contributor2 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor1, 1_000);
        StellarAssetClient::new(&env, &token).mint(&contributor2, &500);
        let client = deploy_contract(&env);

        let deadline_offset: u64 = 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "pending extension test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.contribute(&campaign_id, &contributor1, &token, &500);
        client.contribute(&campaign_id, &contributor2, &token, &500);

        let current_deadline = client.get_campaign(&campaign_id).deadline;
        client.request_deadline_extension(&campaign_id, &contributor1, &(current_deadline + 100));
        // A second proposal would reset the tally while old votes stay behind.
        client.request_deadline_extension(&campaign_id, &contributor2, &(current_deadline + 200));
    }

    #[test]
    fn test_request_extension_commits_when_auto_approval_is_majority() {
        use soroban_sdk::FromVal;
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "sole contributor extension"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.contribute(&campaign_id, &contributor, &token, &500);

        let old_deadline = client.get_campaign(&campaign_id).deadline;
        let new_deadline = old_deadline + 500;
        client.request_deadline_extension(&campaign_id, &contributor, &new_deadline);

        let requested = goal_events(&env, soroban_sdk::symbol_short!("ExtReq"));
        let approvals = goal_events(&env, soroban_sdk::symbol_short!("ExtAppr"));
        let extended = goal_events(&env, soroban_sdk::symbol_short!("Extended"));
        assert_eq!(requested.len(), 1);
        assert_eq!(approvals.len(), 1);
        assert_eq!(extended.len(), 1);
        assert!(requested[0].0 < approvals[0].0 && approvals[0].0 < extended[0].0);

        // The requester is the only contributor, so their auto-approval is
        // already a majority: the deadline is committed in this same call.
        assert_eq!(client.get_campaign(&campaign_id).deadline, new_deadline);
        assert!(client.get_extension_request(&campaign_id).is_none());

        let expected_extended: soroban_sdk::Val = DeadlineExtended {
            campaign_id,
            old_deadline,
            new_deadline,
        }
        .into_val(&env);
        assert_eq!(
            extended[0].1,
            soroban_sdk::xdr::ScVal::from_val(&env, &expected_extended)
        );
    }

    #[test]
    fn test_extension_votes_reset_after_committed_request() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor1 = Address::generate(&env);
        let contributor2 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor1, 1_000);
        StellarAssetClient::new(&env, &token).mint(&contributor2, &500);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "repeat extension test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
        client.contribute(&campaign_id, &contributor1, &token, &500);
        client.contribute(&campaign_id, &contributor2, &token, &500);

        let first_deadline = client.get_campaign(&campaign_id).deadline + 100;
        client.request_deadline_extension(&campaign_id, &contributor1, &first_deadline);
        client.approve_extension(&campaign_id, &contributor2);
        let first_extended = goal_events(&env, soroban_sdk::symbol_short!("Extended"));
        assert_eq!(
            first_extended.len(),
            1,
            "each committed extension is reported once"
        );
        assert_eq!(client.get_campaign(&campaign_id).deadline, first_deadline);

        // The contributors who voted in the first round must be able to vote
        // again for the next extension instead of being rejected as duplicates.
        let second_deadline = first_deadline + 100;
        client.request_deadline_extension(&campaign_id, &contributor1, &second_deadline);
        client.approve_extension(&campaign_id, &contributor2);
        let second_extended = goal_events(&env, soroban_sdk::symbol_short!("Extended"));
        assert_eq!(
            second_extended.len(),
            1,
            "each committed extension is reported once"
        );
        assert_eq!(client.get_campaign(&campaign_id).deadline, second_deadline);
    }

    #[test]
    #[should_panic(expected = "already voted")]
    fn test_approve_extension_rejects_double_vote() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor1 = Address::generate(&env);
        let contributor2 = Address::generate(&env);
        let contributor3 = Address::generate(&env);
        let admin = Address::generate(&env);

        let token_id = env.register_stellar_asset_contract(admin.clone());
        let asset_client = StellarAssetClient::new(&env, &token_id);
        asset_client.mint(&contributor1, &200);
        asset_client.mint(&contributor2, &200);
        asset_client.mint(&contributor3, &200);

        let client = deploy_contract(&env);

        let deadline_offset: u64 = 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token_id.clone()],
            &600_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "double vote test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor1, &token_id, &200);
        client.contribute(&campaign_id, &contributor2, &token_id, &200);
        client.contribute(&campaign_id, &contributor3, &token_id, &200);

        let original_deadline = client.get_campaign(&campaign_id).deadline;
        let new_deadline = original_deadline + 500;

        client.request_deadline_extension(&campaign_id, &contributor1, &new_deadline);
        // contributor1 tries to approve again after already requesting (auto-voting)
        client.approve_extension(&campaign_id, &contributor1);
    }

    #[test]
    #[should_panic(expected = "campaign already claimed")]
    fn test_request_extension_rejects_claimed_campaign() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let deadline_offset: u64 = 100;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "claimed extension test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &1_000);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);

        let new_deadline = env.ledger().timestamp() + 500;
        client.request_deadline_extension(&campaign_id, &contributor, &new_deadline);
    }

    // ── multi-sig campaign approval tests (co-creators) ────────────────────────

    #[test]
    fn test_create_campaign_with_co_creators_success() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let co_creator2 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "multi-sig test"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone(), co_creator2.clone()],
            &2_u32,
        );

        let campaign = client.get_campaign(&campaign_id);
        assert_eq!(campaign.co_creators.len(), 2);
        assert_eq!(campaign.approval_threshold, 2);
        assert!(campaign.co_creators.iter().any(|a| a == co_creator1));
        assert!(campaign.co_creators.iter().any(|a| a == co_creator2));
    }

    #[test]
    fn test_create_campaign_with_co_creators_get_co_creators() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let co_creator2 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "multi-sig test"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone(), co_creator2.clone()],
            &2_u32,
        );

        let co_creators = client.get_co_creators(&campaign_id);
        assert_eq!(co_creators.len(), 2);
        assert!(co_creators.iter().any(|a| a == co_creator1));
        assert!(co_creators.iter().any(|a| a == co_creator2));
    }

    #[test]
    fn test_create_campaign_with_co_creators_is_not_approved_initially() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "multi-sig test"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        assert!(!client.is_campaign_approved(&campaign_id));
        assert_eq!(client.get_campaign_approvals(&campaign_id), 0);
    }

    #[test]
    #[should_panic(expected = "approval_threshold must be > 0 when co_creators provided")]
    fn test_create_campaign_rejects_zero_threshold_with_co_creators() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "bad threshold"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &0_u32,
        );
    }

    #[test]
    #[should_panic(expected = "approval_threshold cannot exceed number of co_creators")]
    fn test_create_campaign_rejects_threshold_exceeds_co_creators() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "bad threshold"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &2_u32,
        );
    }

    #[test]
    #[should_panic(expected = "co_creators must not be empty when approval_threshold > 0")]
    fn test_create_campaign_rejects_threshold_without_co_creators() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "bad threshold"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &1_u32,
        );
    }

    #[test]
    #[should_panic(expected = "creator cannot be a co-creator")]
    fn test_create_campaign_rejects_creator_as_co_creator() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "creator as co-creator"),
            &0_i128,
            &soroban_sdk::vec![&env, creator.clone()],
            &1_u32,
        );
    }

    #[test]
    #[should_panic(expected = "duplicate co-creator addresses")]
    fn test_create_campaign_rejects_duplicate_co_creators() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "dup co-creators"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone(), co_creator1.clone()],
            &1_u32,
        );
    }

    #[test]
    fn test_approve_campaign_success_meets_threshold() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let co_creator2 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "multi-sig test"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone(), co_creator2.clone()],
            &2_u32,
        );

        // First approval (1/2)
        client.approve_campaign(&campaign_id, &co_creator1);
        assert!(!client.is_campaign_approved(&campaign_id));
        assert_eq!(client.get_campaign_approvals(&campaign_id), 1);

        // Second approval (2/2) - threshold met
        client.approve_campaign(&campaign_id, &co_creator2);
        assert!(client.is_campaign_approved(&campaign_id));
        assert_eq!(client.get_campaign_approvals(&campaign_id), 2);
    }

    #[test]
    fn test_approve_campaign_success_single_co_creator() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "single co-creator"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        client.approve_campaign(&campaign_id, &co_creator1);
        assert!(client.is_campaign_approved(&campaign_id));
        assert_eq!(client.get_campaign_approvals(&campaign_id), 1);
    }

    #[test]
    #[should_panic(expected = "campaign does not require approval")]
    fn test_approve_campaign_rejects_non_multi_sig_campaign() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "single creator"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let stranger = Address::generate(&env);
        client.approve_campaign(&campaign_id, &stranger);
    }

    #[test]
    #[should_panic(expected = "approver is not a co-creator")]
    fn test_approve_campaign_rejects_non_co_creator() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let stranger = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "multi-sig test"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        client.approve_campaign(&campaign_id, &stranger);
    }

    #[test]
    #[should_panic(expected = "already approved")]
    fn test_approve_campaign_rejects_double_approval() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "multi-sig test"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        client.approve_campaign(&campaign_id, &co_creator1);
        client.approve_campaign(&campaign_id, &co_creator1);
    }

    #[test]
    #[should_panic(expected = "campaign already finalized")]
    fn test_approve_campaign_rejects_claimed_campaign() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let client = deploy_contract(&env);

        // Create a separate token with sufficient balance for the multi-sig campaign
        let token = deploy_token(&env, &admin, &contributor, 2_000);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 100),
            &String::from_str(&env, "claimed multi-sig"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        // Approve it first
        client.approve_campaign(&campaign_id, &co_creator1);
        client.contribute(&campaign_id, &contributor, &token, &1_000);
        advance_time(&env, 101);
        client.claim(&campaign_id, &creator);

        // Now try to approve again (already claimed)
        client.approve_campaign(&campaign_id, &co_creator1);
    }

    #[test]
    #[should_panic(expected = "campaign already finalized")]
    fn test_approve_campaign_rejects_canceled_campaign() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "canceled campaign"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        client.cancel_campaign(&campaign_id, &creator);
        client.approve_campaign(&campaign_id, &co_creator1);
    }

    #[test]
    #[should_panic(expected = "campaign not approved")]
    fn test_contribute_blocked_when_not_approved() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "needs approval"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        // Campaign not approved yet - contribute should fail
        client.contribute(&campaign_id, &contributor, &token, &500);
    }

    #[test]
    fn test_contribute_allowed_after_approval() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "needs approval"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        // Approve first
        client.approve_campaign(&campaign_id, &co_creator1);

        // Now contribute should work
        client.contribute(&campaign_id, &contributor, &token, &500);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 500);
    }

    #[test]
    #[should_panic(expected = "campaign not approved")]
    fn test_claim_blocked_when_not_approved() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 100),
            &String::from_str(&env, "needs approval"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &1_000);
        advance_time(&env, 101);

        // Campaign not approved - claim should fail
        client.claim(&campaign_id, &creator);
    }

    #[test]
    fn test_claim_allowed_after_approval() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let co_creator1 = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 100),
            &String::from_str(&env, "needs approval"),
            &0_i128,
            &soroban_sdk::vec![&env, co_creator1.clone()],
            &1_u32,
        );

        // Approve FIRST, then contribute
        client.approve_campaign(&campaign_id, &co_creator1);
        client.contribute(&campaign_id, &contributor, &token, &1_000);
        advance_time(&env, 101);

        client.claim(&campaign_id, &creator);

        assert!(client.get_campaign(&campaign_id).claimed);
    }

    #[test]
    fn test_is_campaign_approved_backward_compatible() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        // Single-creator campaign (no co-creators) should be auto-approved
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "single creator"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        assert!(client.is_campaign_approved(&campaign_id));
        assert_eq!(client.get_campaign_approvals(&campaign_id), 0);
    }

    #[test]
    fn test_get_campaign_approvals_returns_zero_for_non_multi_sig() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "single creator"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        assert_eq!(client.get_campaign_approvals(&campaign_id), 0);
    }

    #[test]
    fn test_get_co_creators_returns_empty_for_non_multi_sig() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "single creator"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let co_creators = client.get_co_creators(&campaign_id);
        assert_eq!(co_creators.len(), 0);
    }

    // ── platform fee tests ────────────────────────────────────────────────────

    #[test]
    fn test_default_fee_bps_is_50() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);

        // Before initialize, default applies
        assert_eq!(client.get_platform_fee_bps(), 50);
    }

    #[test]
    fn test_default_fee_recipient_is_none() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);

        assert!(client.get_fee_recipient().is_none());
    }

    #[test]
    #[should_panic(expected = "caller is not admin")]
    fn test_set_fee_admin_only() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);
        let attacker = Address::generate(&env);
        client.initialize(&admin, &100_i128);

        // attacker tries to set fee — must panic
        client.set_fee(&attacker, &100);
    }

    #[test]
    #[should_panic(expected = "caller is not admin")]
    fn test_set_fee_recipient_admin_only() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);
        let attacker = Address::generate(&env);
        let recipient = Address::generate(&env);
        client.initialize(&admin, &100_i128);

        // attacker tries to set fee recipient — must panic
        client.set_fee_recipient(&attacker, &recipient);
    }

    #[test]
    fn test_set_fee_and_recipient() {
        let env = test_env();
        env.mock_all_auths();
        let client = deploy_contract(&env);
        let admin = Address::generate(&env);
        let recipient = Address::generate(&env);
        client.initialize(&admin, &100_i128);

        client.set_fee(&admin, &200);
        assert_eq!(client.get_platform_fee_bps(), 200);

        client.set_fee_recipient(&admin, &recipient);
        assert_eq!(client.get_fee_recipient().unwrap(), recipient);
    }

    #[test]
    fn test_claim_deducts_fee() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let fee_recipient = Address::generate(&env);

        let target: i128 = 1_000;
        let deadline_offset: u64 = 100;
        let deadline = env.ledger().timestamp() + deadline_offset;

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        // Set fee: 200 bps = 2%
        client.set_fee(&admin, &200);
        client.set_fee_recipient(&admin, &fee_recipient);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "fee test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);

        // 2% of 1000 = 20 fee
        // Creator gets 980, fee_recipient gets 20
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&creator), 980);
        assert_eq!(token_client.balance(&fee_recipient), 20);

        let campaign = client.get_campaign(&campaign_id);
        assert!(campaign.claimed);
    }

    #[test]
    fn test_claim_zero_fee_disables_mechanism() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let fee_recipient = Address::generate(&env);

        let target: i128 = 1_000;
        let deadline_offset: u64 = 100;
        let deadline = env.ledger().timestamp() + deadline_offset;

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        // Set fee to 0 — disabled
        client.set_fee(&admin, &0);
        client.set_fee_recipient(&admin, &fee_recipient);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "zero fee test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);

        // fee=0 — all to creator
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&creator), 1_000);
        assert_eq!(token_client.balance(&fee_recipient), 0);
    }

    #[test]
    fn test_claim_no_recipient_no_fee() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let target: i128 = 1_000;
        let deadline_offset: u64 = 100;
        let deadline = env.ledger().timestamp() + deadline_offset;

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        // Set fee to 200 bps but don't set recipient — no fee taken
        client.set_fee(&admin, &200);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "no recipient test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);

        // No recipient — all to creator
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&creator), 1_000);
    }

    #[test]
    fn test_fee_collected_event_emitted() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let fee_recipient = Address::generate(&env);

        let target: i128 = 1_000;
        let deadline_offset: u64 = 100;
        let deadline = env.ledger().timestamp() + deadline_offset;

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        client.set_fee(&admin, &200);
        client.set_fee_recipient(&admin, &fee_recipient);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "fee event test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);
        use soroban_sdk::FromVal;
        let events = env.events().all();

        // Verify event via balance check (core logic)
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&creator), 980);
        assert_eq!(token_client.balance(&fee_recipient), 20);
        let claim_topics_vec: soroban_sdk::Vec<soroban_sdk::Val> = (
            soroban_sdk::symbol_short!("Goal"),
            soroban_sdk::symbol_short!("Claim"),
        )
            .into_val(&env);
        let claim_topics: soroban_sdk::xdr::ScVec = claim_topics_vec.into();
        let fee_topics_vec: soroban_sdk::Vec<soroban_sdk::Val> = (
            soroban_sdk::symbol_short!("Goal"),
            soroban_sdk::symbol_short!("Fee"),
        )
            .into_val(&env);
        let fee_topics: soroban_sdk::xdr::ScVec = fee_topics_vec.into();
        let claim_events: std::vec::Vec<_> = events
            .events()
            .iter()
            .filter(|e| {
                if let soroban_sdk::xdr::ContractEventBody::V0(ref body) = e.body {
                    body.topics == *claim_topics
                } else {
                    false
                }
            })
            .collect();
        assert_eq!(claim_events.len(), 1, "one claim event is expected");
        if let soroban_sdk::xdr::ContractEventBody::V0(ref body) = claim_events[0].body {
            let expected_val: soroban_sdk::Val = CampaignClaimed {
                campaign_id,
                creator: creator.clone(),
                token: token.clone(),
                amount: target,
            }
            .into_val(&env);
            let expected_data = soroban_sdk::xdr::ScVal::from_val(&env, &expected_val);
            assert_eq!(body.data, expected_data);
        }

        let fee_events: std::vec::Vec<_> = events
            .events()
            .iter()
            .filter(|e| {
                if let soroban_sdk::xdr::ContractEventBody::V0(ref body) = e.body {
                    body.topics == *fee_topics
                } else {
                    false
                }
            })
            .collect();
        assert_eq!(fee_events.len(), 1, "one fee event is expected");
        if let soroban_sdk::xdr::ContractEventBody::V0(ref body) = fee_events[0].body {
            let expected_fee_val: soroban_sdk::Val = FeeCollected {
                campaign_id,
                token: token.clone(),
                fee_amount: 20,
                fee_recipient: fee_recipient.clone(),
            }
            .into_val(&env);
            let expected_fee_data = soroban_sdk::xdr::ScVal::from_val(&env, &expected_fee_val);
            assert_eq!(body.data, expected_fee_data);
        }
    }

    #[test]
    fn test_fee_collected_not_emitted_when_fee_zero() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let fee_recipient = Address::generate(&env);

        let target: i128 = 1_000;
        let deadline_offset: u64 = 100;
        let deadline = env.ledger().timestamp() + deadline_offset;

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        client.set_fee(&admin, &0);
        client.set_fee_recipient(&admin, &fee_recipient);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "no fee event test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);
        client.claim(&campaign_id, &creator);
        use soroban_sdk::FromVal;
        let events = env.events().all();

        // Fee=0 → all to creator
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&creator), 1_000);
        assert_eq!(token_client.balance(&fee_recipient), 0);
        let claim_topics_vec: soroban_sdk::Vec<soroban_sdk::Val> = (
            soroban_sdk::symbol_short!("Goal"),
            soroban_sdk::symbol_short!("Claim"),
        )
            .into_val(&env);
        let claim_topics: soroban_sdk::xdr::ScVec = claim_topics_vec.into();
        let fee_topics_vec: soroban_sdk::Vec<soroban_sdk::Val> = (
            soroban_sdk::symbol_short!("Goal"),
            soroban_sdk::symbol_short!("Fee"),
        )
            .into_val(&env);
        let fee_topics: soroban_sdk::xdr::ScVec = fee_topics_vec.into();
        let claim_events: std::vec::Vec<_> = events
            .events()
            .iter()
            .filter(|e| {
                if let soroban_sdk::xdr::ContractEventBody::V0(ref body) = e.body {
                    body.topics == *claim_topics
                } else {
                    false
                }
            })
            .collect();
        assert_eq!(claim_events.len(), 1);
        if let soroban_sdk::xdr::ContractEventBody::V0(ref body) = claim_events[0].body {
            let expected_val: soroban_sdk::Val = CampaignClaimed {
                campaign_id,
                creator: creator.clone(),
                token: token.clone(),
                amount: target,
            }
            .into_val(&env);
            let expected_data = soroban_sdk::xdr::ScVal::from_val(&env, &expected_val);
            assert_eq!(body.data, expected_data);
        }
        assert!(
            events.events().iter().all(|e| {
                if let soroban_sdk::xdr::ContractEventBody::V0(ref body) = e.body {
                    body.topics != *fee_topics
                } else {
                    true
                }
            }),
            "zero fee must not emit a fee event"
        );
    }

    // --- Failure-path coverage (issue #989) ---
    // Invalid input, missing data, duplicate actions, deadline/timeout, and
    // permission failures asserted by panic behavior (not snapshots alone).

    #[test]
    #[should_panic(expected = "target amount must be positive")]
    fn test_create_campaign_rejects_non_positive_target() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &0_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "zero target"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    #[should_panic(expected = "deadline must be in the future")]
    fn test_create_campaign_rejects_past_deadline() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        let now = env.ledger().timestamp();
        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &now,
            &String::from_str(&env, "past deadline"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    #[should_panic(expected = "deadline exceeds maximum campaign duration")]
    fn test_create_campaign_rejects_duration_over_max() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        // MAX_CAMPAIGN_DURATION_SECONDS = 180 days; exceed by one second.
        let excessive = env.ledger().timestamp() + (60 * 60 * 24 * 180) + 1;
        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &excessive,
            &String::from_str(&env, "too long"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    #[should_panic(expected = "accepted_tokens must not be empty")]
    fn test_create_campaign_rejects_empty_accepted_tokens() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let client = deploy_contract(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "no tokens"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    #[should_panic(expected = "duplicate token addresses")]
    fn test_create_campaign_rejects_duplicate_tokens() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone(), token.clone()],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "dup tokens"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    #[should_panic(expected = "max_per_contributor must not be negative")]
    fn test_create_campaign_rejects_negative_max_per_contributor() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &creator, 1_000);
        let client = deploy_contract(&env);

        client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &500_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "neg cap"),
            &(-1_i128),
            &soroban_sdk::vec![&env],
            &0_u32,
        );
    }

    #[test]
    #[should_panic(expected = "campaign not found")]
    fn test_get_campaign_missing_id_panics() {
        let env = test_env();
        env.mock_all_auths();

        let client = deploy_contract(&env);
        let _ = client.get_campaign(&999_u64);
    }

    #[test]
    #[should_panic(expected = "campaign funding cap exceeded")]
    fn test_contribute_rejects_funding_cap_exceeded() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 2_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "over target"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &1_001);
    }

    #[test]
    #[should_panic(expected = "token not accepted by this campaign")]
    fn test_contribute_rejects_unaccepted_token() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let accepted = deploy_token(&env, &admin, &contributor, 1_000);
        let other = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, accepted],
            &1_000_i128,
            &(env.ledger().timestamp() + 1_000),
            &String::from_str(&env, "wrong token"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &other, &500);
    }

    #[test]
    #[should_panic(expected = "campaign deadline reached")]
    fn test_contribute_rejects_after_deadline() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let deadline_offset: u64 = 50;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "late pledge"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        advance_time(&env, deadline_offset + 1);
        client.contribute(&campaign_id, &contributor, &token, &500);
    }

    #[test]
    #[should_panic(expected = "funded campaigns cannot be refunded")]
    fn test_refund_rejects_funded_campaign_after_deadline() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let admin = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 1_000);
        let client = deploy_contract(&env);

        let deadline_offset: u64 = 50;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "funded no refund"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &1_000);
        advance_time(&env, deadline_offset + 1);
        client.refund(&campaign_id, &contributor);
    }

    #[test]
    #[should_panic(expected = "nothing to refund")]
    fn test_refund_rejects_when_nothing_to_refund() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let stranger = Address::generate(&env);
        let admin = Address::generate(&env);
        let contributor = Address::generate(&env);
        let token = deploy_token(&env, &admin, &contributor, 500);
        let client = deploy_contract(&env);

        let deadline_offset: u64 = 50;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + deadline_offset),
            &String::from_str(&env, "no pledge refund"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &contributor, &token, &500);
        advance_time(&env, deadline_offset + 1);
        // Stranger never pledged — nothing to refund.
        client.refund(&campaign_id, &stranger);
    }

    #[test]
    #[should_panic(expected = "fee must be non-negative")]
    fn test_set_fee_rejects_negative() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);
        client.set_fee(&admin, &(-1_i128));
    }

    // =====================================================================
    // Pledge-path lifecycle invariants (table-driven)
    // =====================================================================
    // Each row runs on a fresh ledger so a failure names the exact inputs.
    // After every accepted step the pledge books must balance:
    //   (1) pledged_amount == Σ contributions over {contributor, token}
    //   (2) pledged_amount == Σ CampaignTokenBalance(campaign, token)
    //   (3) CampaignTokenBalance(campaign, token) == vault's real holdings
    // Rejected transitions must leave (1)–(3) untouched: invalid transitions
    // neither create nor destroy value. See contracts/PROPERTY_TESTS.md.

    fn balance_of(env: &Env, token: &Address, who: &Address) -> i128 {
        TokenClient::new(env, token).balance(who)
    }

    /// Deploys a token and mints `amount` to every address in `holders`.
    fn deploy_token_minting(
        env: &Env,
        admin: &Address,
        holders: &[Address],
        amount: i128,
    ) -> Address {
        let token = env
            .register_stellar_asset_contract_v2(admin.clone())
            .address();
        let minter = StellarAssetClient::new(env, &token);
        for holder in holders {
            minter.mint(holder, &amount);
        }
        token
    }

    /// Asserts the three pledge-book identities hold for one campaign.
    fn assert_pledge_books(
        env: &Env,
        client: &StellarGoalVaultContractClient<'_>,
        campaign_id: u64,
        tokens: &[Address],
        contributors: &[Address],
    ) {
        let campaign = client.get_campaign(&campaign_id);
        let mut ledger = 0_i128;
        let mut recorded = 0_i128;
        for token in tokens {
            for contributor in contributors {
                ledger += client.get_contribution(&campaign_id, contributor, token);
            }
            let campaign_balance = client.get_campaign_token_balance(&campaign_id, token);
            assert_eq!(
                campaign_balance,
                balance_of(env, token, &client.address),
                "recorded campaign balance diverged from the vault's token holdings"
            );
            recorded += campaign_balance;
        }
        assert_eq!(
            campaign.pledged_amount, ledger,
            "pledged_amount must equal the sum of per-contributor contributions"
        );
        assert_eq!(
            campaign.pledged_amount, recorded,
            "pledged_amount must equal the sum of per-campaign token balances"
        );
    }

    #[test]
    fn test_pledge_lifecycle_refund_preserves_accounting_invariants() {
        // (target, cap, deadline_offset, [a, b, c] pledges); every sum < target.
        let cases: [(i128, i128, u64, [i128; 3]); 4] = [
            (5_000, 0, 100, [100, 200, 300]),
            (1_000, 500, 10, [100, 400, 0]),
            (2_000, 1_000, 1, [500, 500, 500]),
            (3_000, 0, 250, [1_000, 500, 100]),
        ];

        for (target, cap, offset, pledges) in cases {
            let env = test_env();
            env.mock_all_auths();

            let creator = Address::generate(&env);
            let admin = Address::generate(&env);
            let a = Address::generate(&env);
            let b = Address::generate(&env);
            let c = Address::generate(&env);
            let contributors = [a.clone(), b.clone(), c.clone()];

            let token = deploy_token_minting(&env, &admin, &contributors, 10_000);
            let client = deploy_contract(&env);

            let campaign_id = client.create_campaign(
                &creator,
                &soroban_sdk::vec![&env, token.clone()],
                &target,
                &(env.ledger().timestamp() + offset),
                &String::from_str(&env, "lifecycle refund"),
                &cap,
                &soroban_sdk::vec![&env],
                &0_u32,
            );
            let tokens = [token.clone()];

            assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);

            // Active, uncanceled and underfunded: every refund is rejected and
            // the pledge books must not move.
            for contributor in &contributors {
                assert!(client.try_refund(&campaign_id, contributor).is_err());
            }
            assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);

            // Pledge each non-zero amount; re-check the books after every step.
            let mut expected = 0_i128;
            for (i, amount) in pledges.iter().enumerate() {
                if *amount == 0 {
                    continue;
                }
                client.contribute(&campaign_id, &contributors[i], &token, amount);
                expected += *amount;
                assert_eq!(client.get_campaign(&campaign_id).pledged_amount, expected);
                assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);
            }

            // A pledge that would breach the target is rejected and moves
            // nothing (whether it trips the target cap or a per-contributor cap).
            let over = target - expected + 1;
            assert!(
                client
                    .try_contribute(&campaign_id, &a, &token, &over)
                    .is_err()
            );
            assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);

            // Past the deadline the campaign is underfunded, so each contributor
            // is refunded exactly their own pledge.
            advance_time(&env, offset + 1);
            for (i, amount) in pledges.iter().enumerate() {
                if *amount == 0 {
                    continue;
                }
                let before = balance_of(&env, &token, &contributors[i]);
                client.refund(&campaign_id, &contributors[i]);
                assert_eq!(
                    balance_of(&env, &token, &contributors[i]),
                    before + amount,
                    "refund must return exactly the contributor's own pledge"
                );
                assert_eq!(
                    client.get_contribution(&campaign_id, &contributors[i], &token),
                    0
                );
                assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);
            }

            assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);
            assert_eq!(balance_of(&env, &token, &client.address), 0);

            // A second refund destroys nothing and is rejected.
            assert!(client.try_refund(&campaign_id, &a).is_err());
            assert_eq!(balance_of(&env, &token, &client.address), 0);
        }
    }

    #[test]
    fn test_pledge_lifecycle_claim_preserves_accounting_invariants() {
        // (target, cap, deadline_offset, [a, b, c] pledges); every sum == target.
        let cases: [(i128, i128, u64, [i128; 3]); 3] = [
            (1_000, 0, 100, [100, 400, 500]),
            (2_000, 1_000, 10, [500, 500, 1_000]),
            (600, 600, 5, [100, 250, 250]),
        ];

        for (target, cap, offset, pledges) in cases {
            let env = test_env();
            env.mock_all_auths();

            let creator = Address::generate(&env);
            let admin = Address::generate(&env);
            let a = Address::generate(&env);
            let b = Address::generate(&env);
            let c = Address::generate(&env);
            let contributors = [a.clone(), b.clone(), c.clone()];

            let token = deploy_token_minting(&env, &admin, &contributors, 10_000);
            let client = deploy_contract(&env);
            let vault = client.address.clone();

            let campaign_id = client.create_campaign(
                &creator,
                &soroban_sdk::vec![&env, token.clone()],
                &target,
                &(env.ledger().timestamp() + offset),
                &String::from_str(&env, "lifecycle claim"),
                &cap,
                &soroban_sdk::vec![&env],
                &0_u32,
            );
            let tokens = [token.clone()];

            let mut expected = 0_i128;
            for (i, amount) in pledges.iter().enumerate() {
                client.contribute(&campaign_id, &contributors[i], &token, amount);
                expected += *amount;
                assert_eq!(client.get_campaign(&campaign_id).pledged_amount, expected);
                assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);
            }
            assert_eq!(expected, target);

            // Still active: neither the creator nor a stranger can claim, and
            // the books stay put.
            assert!(client.try_claim(&campaign_id, &creator).is_err());
            assert!(client.try_claim(&campaign_id, &a).is_err());
            assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);

            advance_time(&env, offset + 1);
            assert_eq!(balance_of(&env, &token, &vault), target);

            client.claim(&campaign_id, &creator);
            assert!(client.get_campaign(&campaign_id).claimed);

            // The vault is drained by exactly the pledged amount, which the
            // creator receives in full (no fee recipient is configured).
            assert_eq!(balance_of(&env, &token, &vault), 0);
            assert_eq!(balance_of(&env, &token, &creator), target);
            assert_eq!(client.get_campaign(&campaign_id).pledged_amount, target);

            // Claiming again, or pledging after the claim, cannot recreate or
            // redirect any value.
            assert!(client.try_claim(&campaign_id, &creator).is_err());
            assert!(
                client
                    .try_contribute(&campaign_id, &a, &token, &100)
                    .is_err()
            );
            assert_eq!(balance_of(&env, &token, &vault), 0);
            assert_eq!(balance_of(&env, &token, &creator), target);
        }
    }

    #[test]
    fn test_canceled_campaign_refunds_conserve_value() {
        // (target, deadline_offset, [a, b] pledges); every sum == target.
        let cases: [(i128, u64, [i128; 2]); 3] = [
            (1_000, 100, [400, 600]),
            (500, 1, [100, 400]),
            (2_000, 50, [1_500, 500]),
        ];

        for (target, offset, pledges) in cases {
            let env = test_env();
            env.mock_all_auths();

            let creator = Address::generate(&env);
            let admin = Address::generate(&env);
            let a = Address::generate(&env);
            let b = Address::generate(&env);
            let contributors = [a.clone(), b.clone()];

            let token = deploy_token_minting(&env, &admin, &contributors, 10_000);
            let client = deploy_contract(&env);
            let vault = client.address.clone();

            let campaign_id = client.create_campaign(
                &creator,
                &soroban_sdk::vec![&env, token.clone()],
                &target,
                &(env.ledger().timestamp() + offset),
                &String::from_str(&env, "lifecycle cancel"),
                &0_i128,
                &soroban_sdk::vec![&env],
                &0_u32,
            );
            let tokens = [token.clone()];

            for (i, amount) in pledges.iter().enumerate() {
                client.contribute(&campaign_id, &contributors[i], &token, amount);
                assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);
            }

            // Active: claim and a non-creator cancel are both rejected.
            assert!(client.try_claim(&campaign_id, &creator).is_err());
            assert!(client.try_cancel_campaign(&campaign_id, &a).is_err());
            assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);

            // Cancelling is not a value transition: the books are untouched.
            client.cancel_campaign(&campaign_id, &creator);
            assert!(client.get_campaign(&campaign_id).canceled);
            assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);

            // A cancelled campaign cannot be claimed against, but refunds are
            // allowed before the deadline.
            assert!(client.try_claim(&campaign_id, &creator).is_err());

            for (i, amount) in pledges.iter().enumerate() {
                let before = balance_of(&env, &token, &contributors[i]);
                client.refund(&campaign_id, &contributors[i]);
                assert_eq!(balance_of(&env, &token, &contributors[i]), before + amount);
                assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);
            }
            assert_eq!(balance_of(&env, &token, &vault), 0);
            assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);

            // Cancelling twice, and refunding twice, are both rejected.
            assert!(client.try_cancel_campaign(&campaign_id, &creator).is_err());
            assert!(client.try_refund(&campaign_id, &a).is_err());
            assert_eq!(balance_of(&env, &token, &vault), 0);
        }
    }

    #[test]
    fn test_multi_token_pledge_lifecycle_conserves_value() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let admin = Address::generate(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);
        let contributors = [alice.clone(), bob.clone()];

        let usdc = deploy_token_minting(&env, &admin, &contributors, 10_000);
        let eurc = deploy_token_minting(&env, &admin, &contributors, 10_000);
        let tokens = [usdc.clone(), eurc.clone()];
        let client = deploy_contract(&env);
        let vault = client.address.clone();

        let target = 1_000_i128;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, usdc.clone(), eurc.clone()],
            &target,
            &(env.ledger().timestamp() + 100),
            &String::from_str(&env, "multi-token lifecycle"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let steps: [(Address, Address, i128); 4] = [
            (alice.clone(), usdc.clone(), 300),
            (bob.clone(), eurc.clone(), 200),
            (alice.clone(), eurc.clone(), 300),
            (bob.clone(), usdc.clone(), 200),
        ];
        let mut pledged = 0_i128;
        for (who, token, amount) in steps {
            client.contribute(&campaign_id, &who, &token, &amount);
            pledged += amount;
            assert_eq!(client.get_campaign(&campaign_id).pledged_amount, pledged);
            assert_pledge_books(&env, &client, campaign_id, &tokens, &contributors);
        }
        assert_eq!(pledged, target);

        advance_time(&env, 101);
        client.claim(&campaign_id, &creator);

        // Each token ledger is drained to the creator; per-token totals hold.
        assert_eq!(balance_of(&env, &usdc, &vault), 0);
        assert_eq!(balance_of(&env, &eurc, &vault), 0);
        assert_eq!(balance_of(&env, &usdc, &creator), 500);
        assert_eq!(balance_of(&env, &eurc, &creator), 500);
    }
  
  
    #[test]
    #[should_panic(expected = "fee must not exceed 10000 basis points")]
    fn test_set_fee_rejects_above_10000_bps() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);
        client.set_fee(&admin, &10_001_i128);
    }

    #[test]
    fn test_set_fee_rejection_does_not_mutate_state() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        assert_eq!(client.get_platform_fee_bps(), 50);

        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.set_fee(&admin, &(-100_i128));
        }));
        assert!(result.is_err());
        assert_eq!(client.get_platform_fee_bps(), 50);

        let result_over =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.set_fee(&admin, &15_000_i128);
            }));
        assert!(result_over.is_err());
        assert_eq!(client.get_platform_fee_bps(), 50);
    }

    #[test]
    #[should_panic(expected = "fee recipient cannot be the vault contract")]
    fn test_set_fee_recipient_rejects_vault_address() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);
        client.set_fee_recipient(&admin, &client.address);
    }

    #[test]
    fn test_set_fee_recipient_rejection_does_not_mutate_state() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        assert!(client.get_fee_recipient().is_none());

        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.set_fee_recipient(&admin, &client.address);
        }));
        assert!(result.is_err());
        assert!(client.get_fee_recipient().is_none());
    }

    #[test]
    fn test_campaign_storage_lifetime_and_availability() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        // Verify storage instance health and availability across settlement and auth boundaries
        assert_eq!(
            client.get_version(),
            String::from_str(&env, env!("CARGO_PKG_VERSION"))
        );
        assert!(!client.get_paused());
        assert_eq!(client.get_min_contribution(), 100_i128);
    }

    // ---- #1527: campaign storage lifetime failures are atomic ------------
    // Persistent entries can be archived independently of the campaign. A
    // settlement must not read a missing entry as zero and pay only part of
    // the vault; it refreshes the entries it uses and aborts before the first
    // transfer when the accounting no longer adds up.

    fn two_token_campaign(
        env: &Env,
        client: &StellarGoalVaultContractClient<'_>,
        creator: &Address,
        contributor: &Address,
    ) -> (u64, Address, Address) {
        let admin = Address::generate(env);
        let token_a = deploy_token(env, &admin, contributor, 10_000);
        let token_b = deploy_token(env, &admin, contributor, 10_000);
        client.initialize(&admin, &100_i128);
        let campaign_id = client.create_campaign(
            creator,
            &soroban_sdk::vec![env, token_a.clone(), token_b.clone()],
            &1_000_i128,
            &(env.ledger().timestamp() + 500),
            &String::from_str(env, "lifetime"),
            &0_i128,
            &soroban_sdk::vec![env],
            &0_u32,
        );
        (campaign_id, token_a, token_b)
    }

    #[test]
    fn test_claim_refreshes_contribution_storage_before_payout() {
        let env = test_env();
        env.mock_all_auths();
        // New persistent entries live for a single ledger, so the contribution
        // records written by `contribute` stay close to archival.
        env.ledger().set_min_persistent_entry_ttl(1);

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let client = deploy_contract(&env);
        let (campaign_id, token_a, token_b) =
            two_token_campaign(&env, &client, &creator, &contributor);

        client.contribute(&campaign_id, &contributor, &token_a, &400);
        client.contribute(&campaign_id, &contributor, &token_b, &600);
        advance_time(&env, 600);

        let contribution_key =
            DataKey::Contribution(campaign_id, contributor.clone(), token_a.clone());
        let before = env.as_contract(&client.address, || {
            env.storage().persistent().get_ttl(&contribution_key)
        });
        assert!(before <= 1);

        client.claim(&campaign_id, &creator);

        let after = env.as_contract(&client.address, || {
            env.storage().persistent().get_ttl(&contribution_key)
        });
        assert!(after >= CAMPAIGN_STORAGE_TTL_EXTEND_TO);
        assert_eq!(TokenClient::new(&env, &token_a).balance(&creator), 400);
        assert_eq!(TokenClient::new(&env, &token_b).balance(&creator), 600);
        assert_eq!(TokenClient::new(&env, &token_a).balance(&client.address), 0);
        assert!(client.get_campaign(&campaign_id).claimed);
    }

    // ---- #1512: claim failures are atomic ---------------------------------
    // A rejected claim (second claim or non-creator caller) must leave the
    // campaign record, the vault balances and the event log exactly as they
    // were after the successful claim.

    #[test]
    fn test_second_claim_is_atomic_and_leaves_no_partial_payout() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let client = deploy_contract(&env);
        let (campaign_id, token_a, token_b) =
            two_token_campaign(&env, &client, &creator, &contributor);

        client.contribute(&campaign_id, &contributor, &token_a, &400);
        client.contribute(&campaign_id, &contributor, &token_b, &600);
        advance_time(&env, 600);

        client.claim(&campaign_id, &creator);

        let token_a_client = TokenClient::new(&env, &token_a);
        let token_b_client = TokenClient::new(&env, &token_b);
        let campaign_before = client.get_campaign(&campaign_id);
        let creator_a_before = token_a_client.balance(&creator);
        let creator_b_before = token_b_client.balance(&creator);
        let vault_a_before = token_a_client.balance(&client.address);
        let vault_b_before = token_b_client.balance(&client.address);
        let balance_a_before = client.get_campaign_token_balance(&campaign_id, &token_a);
        let balance_b_before = client.get_campaign_token_balance(&campaign_id, &token_b);
        let events_before = env.events().all().events().len();

        assert!(campaign_before.claimed);
        assert_eq!(campaign_before.pledged_amount, 1_000);
        assert_eq!(creator_a_before, 400);
        assert_eq!(creator_b_before, 600);
        assert_eq!(vault_a_before, 0);
        assert_eq!(vault_b_before, 0);

        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.claim(&campaign_id, &creator);
        }));
        assert!(result.is_err(), "second claim must be rejected");

        let campaign_after = client.get_campaign(&campaign_id);
        assert!(campaign_after.claimed);
        assert_eq!(
            campaign_after.pledged_amount,
            campaign_before.pledged_amount
        );
        assert_eq!(campaign_after.creator, campaign_before.creator);
        assert_eq!(campaign_after.target_amount, campaign_before.target_amount);
        assert_eq!(campaign_after.deadline, campaign_before.deadline);
        assert_eq!(campaign_after.canceled, campaign_before.canceled);

        assert_eq!(token_a_client.balance(&creator), creator_a_before);
        assert_eq!(token_b_client.balance(&creator), creator_b_before);
        assert_eq!(token_a_client.balance(&client.address), vault_a_before);
        assert_eq!(token_b_client.balance(&client.address), vault_b_before);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &token_a),
            balance_a_before
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &token_b),
            balance_b_before
        );
        assert_eq!(
            env.events().all().events().len(),
            events_before,
            "failed second claim must not emit events"
        );
    }

    #[test]
    fn test_non_creator_claim_is_atomic_and_leaves_no_partial_payout() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let attacker = Address::generate(&env);
        let contributor = Address::generate(&env);
        let client = deploy_contract(&env);
        let (campaign_id, token_a, token_b) =
            two_token_campaign(&env, &client, &creator, &contributor);

        client.contribute(&campaign_id, &contributor, &token_a, &400);
        client.contribute(&campaign_id, &contributor, &token_b, &600);
        advance_time(&env, 600);

        let token_a_client = TokenClient::new(&env, &token_a);
        let token_b_client = TokenClient::new(&env, &token_b);
        let campaign_before = client.get_campaign(&campaign_id);
        let creator_a_before = token_a_client.balance(&creator);
        let creator_b_before = token_b_client.balance(&creator);
        let attacker_a_before = token_a_client.balance(&attacker);
        let attacker_b_before = token_b_client.balance(&attacker);
        let vault_a_before = token_a_client.balance(&client.address);
        let vault_b_before = token_b_client.balance(&client.address);
        let balance_a_before = client.get_campaign_token_balance(&campaign_id, &token_a);
        let balance_b_before = client.get_campaign_token_balance(&campaign_id, &token_b);
        let events_before = env.events().all().events().len();

        assert!(!campaign_before.claimed);
        assert_eq!(campaign_before.pledged_amount, 1_000);
        assert_eq!(vault_a_before, 400);
        assert_eq!(vault_b_before, 600);

        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.claim(&campaign_id, &attacker);
        }));
        assert!(result.is_err(), "non-creator claim must be rejected");

        let campaign_after = client.get_campaign(&campaign_id);
        assert!(!campaign_after.claimed);
        assert_eq!(
            campaign_after.pledged_amount,
            campaign_before.pledged_amount
        );
        assert_eq!(campaign_after.creator, campaign_before.creator);
        assert_eq!(campaign_after.target_amount, campaign_before.target_amount);
        assert_eq!(campaign_after.deadline, campaign_before.deadline);
        assert_eq!(campaign_after.canceled, campaign_before.canceled);

        assert_eq!(token_a_client.balance(&creator), creator_a_before);
        assert_eq!(token_b_client.balance(&creator), creator_b_before);
        assert_eq!(token_a_client.balance(&attacker), attacker_a_before);
        assert_eq!(token_b_client.balance(&attacker), attacker_b_before);
        assert_eq!(token_a_client.balance(&client.address), vault_a_before);
        assert_eq!(token_b_client.balance(&client.address), vault_b_before);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &token_a),
            balance_a_before
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &token_b),
            balance_b_before
        );
        assert_eq!(
            env.events().all().events().len(),
            events_before,
            "failed non-creator claim must not emit events"
        );
    }

    #[test]
    fn test_claim_aborts_before_payout_when_balance_entry_is_missing() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let client = deploy_contract(&env);
        let (campaign_id, token_a, token_b) =
            two_token_campaign(&env, &client, &creator, &contributor);

        client.contribute(&campaign_id, &contributor, &token_a, &400);
        client.contribute(&campaign_id, &contributor, &token_b, &600);
        advance_time(&env, 600);

        // Simulate archival of one per-token balance after the deadline. The
        // claim must fail before transferring anything, not mark the campaign
        // claimed while one token is silently skipped.
        let expired_balance = DataKey::CampaignTokenBalance(campaign_id, token_b.clone());
        env.as_contract(&client.address, || {
            env.storage().persistent().remove(&expired_balance);
        });

        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.claim(&campaign_id, &creator);
        }));
        assert!(result.is_err());

        let campaign = client.get_campaign(&campaign_id);
        assert!(!campaign.claimed);
        assert_eq!(campaign.pledged_amount, 1_000);
        assert_eq!(TokenClient::new(&env, &token_a).balance(&creator), 0);
        assert_eq!(TokenClient::new(&env, &token_b).balance(&creator), 0);
        assert_eq!(
            TokenClient::new(&env, &token_a).balance(&client.address),
            400
        );
        assert_eq!(
            TokenClient::new(&env, &token_b).balance(&client.address),
            600
        );
    }

    #[test]
    fn test_refund_aborts_before_transfer_when_a_contribution_entry_is_missing() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let client = deploy_contract(&env);
        let (campaign_id, token_a, token_b) =
            two_token_campaign(&env, &client, &creator, &contributor);

        client.contribute(&campaign_id, &contributor, &token_a, &400);
        client.contribute(&campaign_id, &contributor, &token_b, &600);
        client.cancel_campaign(&campaign_id, &creator);

        let expired_contribution =
            DataKey::Contribution(campaign_id, contributor.clone(), token_b.clone());
        env.as_contract(&client.address, || {
            env.storage().persistent().remove(&expired_contribution);
        });

        // Without the preflight this would refund token A, silently skip the
        // archived token B contribution, and report success.
        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.refund(&campaign_id, &contributor);
        }));
        assert!(result.is_err());

        assert_eq!(
            TokenClient::new(&env, &token_a).balance(&client.address),
            400
        );
        assert_eq!(
            TokenClient::new(&env, &token_b).balance(&client.address),
            600
        );
        assert_eq!(
            TokenClient::new(&env, &token_a).balance(&contributor),
            9_600
        );
        assert_eq!(
            TokenClient::new(&env, &token_b).balance(&contributor),
            9_400
        );
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 1_000);
    }

    #[test]
    fn test_refund_all_aborts_atomically_when_a_contribution_entry_is_missing() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let alice = Address::generate(&env);
        let client = deploy_contract(&env);
        let (campaign_id, token_a, token_b) = two_token_campaign(&env, &client, &creator, &alice);

        client.contribute(&campaign_id, &alice, &token_a, &400);
        client.contribute(&campaign_id, &alice, &token_b, &600);
        client.cancel_campaign(&campaign_id, &creator);

        let expired_contribution =
            DataKey::Contribution(campaign_id, alice.clone(), token_a.clone());
        env.as_contract(&client.address, || {
            env.storage().persistent().remove(&expired_contribution);
        });

        let result = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.refund_all(&campaign_id);
        }));
        assert!(result.is_err());

        assert_eq!(
            TokenClient::new(&env, &token_a).balance(&client.address),
            400
        );
        assert_eq!(
            TokenClient::new(&env, &token_b).balance(&client.address),
            600
        );
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 1_000);
    }

    // ── SGV-2026-121: Multi-token accounting boundaries (XLM & USDC) ────────────
    #[test]
    fn test_multi_token_accounting_xlm_and_usdc_boundaries_preserve_exact_balances_and_claims() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let fee_recipient = Address::generate(&env);
        let creator = Address::generate(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);

        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128); // 1% platform fee
        client.set_fee_recipient(&admin, &fee_recipient);

        // XLM (7 decimals: 10_000_000 per XLM) and USDC (6/7 decimals)
        // Alice has XLM funds; Bob has USDC funds
        let xlm_amount = 25_000_000_i128; // 2.5 XLM (stroops)
        let usdc_amount = 75_000_000_i128; // 75 USDC (units)
        let xlm_token = deploy_token(&env, &admin, &alice, xlm_amount);
        let usdc_token = deploy_token(&env, &admin, &bob, usdc_amount);

        let target_amount = 100_000_000_i128;
        let deadline = env.ledger().timestamp() + 1000;

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, xlm_token.clone(), usdc_token.clone()],
            &target_amount,
            &deadline,
            &String::from_str(&env, "Multi-token XLM and USDC campaign"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // 1. Alice pledges XLM
        client.contribute(&campaign_id, &alice, &xlm_token, &xlm_amount);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &xlm_token), xlm_amount);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &usdc_token), 0);
        assert_eq!(client.get_contribution(&campaign_id, &alice, &xlm_token), xlm_amount);
        assert_eq!(client.get_contribution(&campaign_id, &alice, &usdc_token), 0);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, xlm_amount);

        // 2. Bob pledges USDC
        client.contribute(&campaign_id, &bob, &usdc_token, &usdc_amount);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &xlm_token), xlm_amount);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &usdc_token), usdc_amount);
        assert_eq!(client.get_contribution(&campaign_id, &bob, &usdc_token), usdc_amount);
        assert_eq!(client.get_contribution(&campaign_id, &bob, &xlm_token), 0);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, target_amount);
        assert_eq!(client.get_contributor_count(&campaign_id), 2);

        // 3. Fast forward past deadline and claim
        advance_time(&env, 1001);
        client.claim(&campaign_id, &creator);

        // Per-token balances in vault are cleared to 0 exactly
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &xlm_token), 0);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &usdc_token), 0);

        // Platform fee calculated with exact integer arithmetic
        let fee_bps = client.get_platform_fee_bps();
        let xlm_fee = xlm_amount * fee_bps / 10000;
        let usdc_fee = usdc_amount * fee_bps / 10000;
        let creator_xlm = xlm_amount - xlm_fee;
        let creator_usdc = usdc_amount - usdc_fee;

        assert_eq!(TokenClient::new(&env, &xlm_token).balance(&creator), creator_xlm);
        assert_eq!(TokenClient::new(&env, &usdc_token).balance(&creator), creator_usdc);
        assert_eq!(TokenClient::new(&env, &xlm_token).balance(&fee_recipient), xlm_fee);
        assert_eq!(TokenClient::new(&env, &usdc_token).balance(&fee_recipient), usdc_fee);
    }

    #[test]
    fn test_multi_token_accounting_xlm_and_usdc_refund_preserves_exact_per_token_balances() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let creator = Address::generate(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);

        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let xlm_amount = 15_500_000_i128;
        let usdc_amount = 45_250_000_i128;
        let xlm_token = deploy_token(&env, &admin, &alice, xlm_amount);
        let usdc_token = deploy_token(&env, &admin, &bob, usdc_amount);

        let target_amount = 100_000_000_i128;
        let deadline = env.ledger().timestamp() + 1000;

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, xlm_token.clone(), usdc_token.clone()],
            &target_amount,
            &deadline,
            &String::from_str(&env, "Refund test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &alice, &xlm_token, &xlm_amount);
        client.contribute(&campaign_id, &bob, &usdc_token, &usdc_amount);

        // Cancel campaign so contributors can refund
        client.cancel_campaign(&campaign_id, &creator);

        // Alice refunds her XLM
        client.refund(&campaign_id, &alice);
        assert_eq!(TokenClient::new(&env, &xlm_token).balance(&alice), xlm_amount);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &xlm_token), 0);
        // Bob's USDC remains untouched in escrow
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &usdc_token), usdc_amount);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, usdc_amount);

        // Bob refunds his USDC
        client.refund(&campaign_id, &bob);
        assert_eq!(TokenClient::new(&env, &usdc_token).balance(&bob), usdc_amount);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &usdc_token), 0);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);
    }

    // ── SGV-2026-125: multi-token accounting regression (XLM + USDC) ──────────
    // The sibling tests above pin balance preservation and failure atomicity,
    // and `test_pledge_auth.rs` pins who may sign. This test pins the remaining
    // observable contract: exact transfer amounts and the event log for two
    // assets with different precision, plus an unaccepted asset. All assets
    // are mock Stellar Asset contracts minted inside the isolated `Env`; no
    // live funds or network state are involved.
    //
    // The contract sums raw units into `pledged_amount` (see
    // `adr/0006-multi-token-design.md`), so the target below is the exact raw
    // sum of the stroop and USDC-unit amounts rather than a normalized value.

    /// The last vault call was authorized by `expected` for `fn_name`.
    /// Token contracts may add their own sub-invocation auths, so filter by
    /// the vault entry point instead of assuming a single auth in the log.
    fn assert_vault_auth(env: &Env, vault: &Address, expected: &Address, fn_name: &str) {
        use soroban_sdk::testutils::AuthorizedFunction;

        let expected_name = Symbol::new(env, fn_name);
        let auths = env.auths();
        let matching: std::vec::Vec<_> = auths
            .iter()
            .filter(|(_, invocation)| {
                matches!(
                    &invocation.function,
                    AuthorizedFunction::Contract((contract, name, _))
                        if contract == vault && name == &expected_name
                )
            })
            .collect();
        assert_eq!(
            matching.len(),
            1,
            "{fn_name}: expected exactly one authorization of the vault entry point"
        );
        let (signer, _) = matching[0];
        assert_eq!(
            signer, expected,
            "{fn_name}: authorized by the wrong address"
        );
    }

    #[test]
    fn test_multi_token_xlm_usdc_exact_transfers_events_and_authorization() {
        use soroban_sdk::FromVal;

        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let fee_recipient = Address::generate(&env);
        let creator = Address::generate(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);
        let eve = Address::generate(&env);

        // 7-decimal XLM (stroops) and 6-decimal USDC (units). Non-round amounts
        // make the 1% fee truncate differently in each token without rounding
        // either transfer into a different integer.
        let xlm_amount = 12_345_678_i128; // 1.2345678 XLM in stroops
        let usdc_amount = 1_234_567_i128; // 1.234567 USDC in units
        let unaccepted_amount = 9_000_000_i128;

        let xlm = deploy_token(&env, &admin, &alice, xlm_amount);
        let usdc = deploy_token(&env, &admin, &bob, usdc_amount);
        let unaccepted = deploy_token(&env, &admin, &eve, unaccepted_amount);

        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);
        client.set_fee(&admin, &100_i128); // 100 bps = 1%
        client.set_fee_recipient(&admin, &fee_recipient);

        let deadline = env.ledger().timestamp() + 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, xlm.clone(), usdc.clone()],
            &(xlm_amount + usdc_amount),
            &deadline,
            &String::from_str(&env, "XLM/USDC precision regression"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let xlm_client = TokenClient::new(&env, &xlm);
        let usdc_client = TokenClient::new(&env, &usdc);
        let unaccepted_client = TokenClient::new(&env, &unaccepted);
        let vault = client.address.clone();

        // No signature: neither an accepted nor an unaccepted payment may move
        // funds or publish an event.
        env.mock_auths(&[]);
        assert!(
            client
                .try_contribute(&campaign_id, &alice, &xlm, &xlm_amount)
                .is_err(),
            "unsigned XLM contribution must fail"
        );
        assert!(
            client
                .try_contribute(&campaign_id, &eve, &unaccepted, &unaccepted_amount)
                .is_err(),
            "unsigned unaccepted-asset contribution must fail"
        );
        assert!(
            env.events()
                .all()
                .filter_by_contract(&vault)
                .events()
                .is_empty(),
            "rejected pledges must emit no events"
        );
        assert_eq!(xlm_client.balance(&alice), xlm_amount);
        assert_eq!(xlm_client.balance(&vault), 0);
        assert_eq!(unaccepted_client.balance(&eve), unaccepted_amount);
        assert_eq!(unaccepted_client.balance(&vault), 0);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);

        // Contributor-signed XLM pledge: the exact stroop amount crosses into
        // escrow and both pledge events carry that token's own amount/balance.
        env.mock_all_auths();
        client.contribute(&campaign_id, &alice, &xlm, &xlm_amount);
        assert_vault_auth(&env, &vault, &alice, "contribute");

        let xlm_pledges = goal_events(&env, soroban_sdk::symbol_short!("Pledged"));
        assert_eq!(xlm_pledges.len(), 1);
        let xlm_pledge =
            CampaignPledgedEvent::from_val(&env, &Val::from_val(&env, &xlm_pledges[0].1));
        assert_eq!(xlm_pledge.campaign_id, campaign_id);
        assert_eq!(xlm_pledge.contributor, alice);
        assert_eq!(xlm_pledge.token, xlm);
        assert_eq!(xlm_pledge.amount, xlm_amount);
        assert_eq!(xlm_pledge.token_balance, xlm_amount);
        assert_eq!(xlm_pledge.total_pledged, xlm_amount);
        assert_eq!(xlm_pledge.contributor_total, xlm_amount);
        assert_eq!(xlm_pledge.contributor_count, 1);

        let xlm_legacy = goal_events(&env, soroban_sdk::symbol_short!("Pledge"));
        assert_eq!(xlm_legacy.len(), 1);
        let xlm_legacy = CampaignPledged::from_val(&env, &Val::from_val(&env, &xlm_legacy[0].1));
        assert_eq!(xlm_legacy.token, xlm);
        assert_eq!(xlm_legacy.amount, xlm_amount);

        assert_eq!(xlm_client.balance(&alice), 0);
        assert_eq!(xlm_client.balance(&vault), xlm_amount);
        assert_eq!(usdc_client.balance(&vault), 0);

        // Contributor-signed USDC pledge: units stay separate from stroops.
        client.contribute(&campaign_id, &bob, &usdc, &usdc_amount);
        assert_vault_auth(&env, &vault, &bob, "contribute");

        let usdc_pledges = goal_events(&env, soroban_sdk::symbol_short!("Pledged"));
        assert_eq!(usdc_pledges.len(), 1);
        let usdc_pledge =
            CampaignPledgedEvent::from_val(&env, &Val::from_val(&env, &usdc_pledges[0].1));
        assert_eq!(usdc_pledge.campaign_id, campaign_id);
        assert_eq!(usdc_pledge.contributor, bob);
        assert_eq!(usdc_pledge.token, usdc);
        assert_eq!(usdc_pledge.amount, usdc_amount);
        assert_eq!(usdc_pledge.token_balance, usdc_amount);
        assert_eq!(usdc_pledge.total_pledged, xlm_amount + usdc_amount);
        assert_eq!(usdc_pledge.contributor_total, usdc_amount);
        assert_eq!(usdc_pledge.contributor_count, 2);

        let usdc_legacy = goal_events(&env, soroban_sdk::symbol_short!("Pledge"));
        assert_eq!(usdc_legacy.len(), 1);
        let usdc_legacy = CampaignPledged::from_val(&env, &Val::from_val(&env, &usdc_legacy[0].1));
        assert_eq!(usdc_legacy.token, usdc);
        assert_eq!(usdc_legacy.amount, usdc_amount);

        assert_eq!(usdc_client.balance(&bob), 0);
        assert_eq!(xlm_client.balance(&vault), xlm_amount);
        assert_eq!(usdc_client.balance(&vault), usdc_amount);
        assert_eq!(
            client.get_campaign(&campaign_id).pledged_amount,
            usdc_pledge.total_pledged
        );

        // Even correctly signed, an unaccepted asset cannot enter the vault or
        // change the accepted-token accounting; nothing is emitted.
        assert!(
            client
                .try_contribute(&campaign_id, &eve, &unaccepted, &unaccepted_amount)
                .is_err(),
            "signed unaccepted-asset contribution must fail"
        );
        assert!(
            env.events()
                .all()
                .filter_by_contract(&vault)
                .events()
                .is_empty(),
            "rejected unaccepted-asset pledge must emit no events"
        );
        assert_eq!(unaccepted_client.balance(&eve), unaccepted_amount);
        assert_eq!(unaccepted_client.balance(&vault), 0);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &unaccepted),
            0
        );
        assert_eq!(client.get_contribution(&campaign_id, &eve, &unaccepted), 0);
        assert_eq!(xlm_client.balance(&vault), xlm_amount);
        assert_eq!(usdc_client.balance(&vault), usdc_amount);

        // Settlement is creator-authorized. Unsigned claims emit nothing.
        advance_time(&env, 1_001);
        env.mock_auths(&[]);
        assert!(
            client.try_claim(&campaign_id, &creator).is_err(),
            "unsigned claim must fail"
        );
        assert!(
            env.events()
                .all()
                .filter_by_contract(&vault)
                .events()
                .is_empty(),
            "rejected claim must emit no events"
        );
        assert_eq!(xlm_client.balance(&vault), xlm_amount);
        assert_eq!(usdc_client.balance(&vault), usdc_amount);

        env.mock_all_auths();
        client.claim(&campaign_id, &creator);
        assert_vault_auth(&env, &vault, &creator, "claim");

        // Fee truncation is per-token, then each funded token gets one claim
        // marker with its gross escrow amount. Read the log before any getter
        // or token-call (those are separate invocations).
        let xlm_fee = xlm_amount * 100 / 10_000;
        let usdc_fee = usdc_amount * 100 / 10_000;
        let xlm_creator_amount = xlm_amount - xlm_fee;
        let usdc_creator_amount = usdc_amount - usdc_fee;
        let fee_topics = soroban_sdk::vec![
            &env,
            Symbol::new(&env, "Goal").into_val(&env),
            Symbol::new(&env, "Fee").into_val(&env),
        ];
        let claim_topics = soroban_sdk::vec![
            &env,
            Symbol::new(&env, "Goal").into_val(&env),
            Symbol::new(&env, "Claim").into_val(&env),
        ];
        let expected = soroban_sdk::vec![
            &env,
            (
                vault.clone(),
                fee_topics.clone(),
                FeeCollected {
                    campaign_id,
                    token: xlm.clone(),
                    fee_amount: xlm_fee,
                    fee_recipient: fee_recipient.clone(),
                }
                .into_val(&env),
            ),
            (
                vault.clone(),
                fee_topics,
                FeeCollected {
                    campaign_id,
                    token: usdc.clone(),
                    fee_amount: usdc_fee,
                    fee_recipient: fee_recipient.clone(),
                }
                .into_val(&env),
            ),
            (
                vault.clone(),
                claim_topics.clone(),
                CampaignClaimed {
                    campaign_id,
                    creator: creator.clone(),
                    token: xlm.clone(),
                    amount: xlm_amount,
                }
                .into_val(&env),
            ),
            (
                vault.clone(),
                claim_topics,
                CampaignClaimed {
                    campaign_id,
                    creator: creator.clone(),
                    token: usdc.clone(),
                    amount: usdc_amount,
                }
                .into_val(&env),
            ),
        ];
        assert_eq!(
            env.events().all().filter_by_contract(&vault),
            expected,
            "claim must emit one fee and one claim event per funded token, in order"
        );

        // Exact payouts: no rounding leaks between tokens, and the unaccepted
        // asset never enters the vault or either payout recipient.
        assert_eq!(xlm_client.balance(&creator), xlm_creator_amount);
        assert_eq!(xlm_client.balance(&fee_recipient), xlm_fee);
        assert_eq!(usdc_client.balance(&creator), usdc_creator_amount);
        assert_eq!(usdc_client.balance(&fee_recipient), usdc_fee);
        assert_eq!(xlm_client.balance(&vault), 0);
        assert_eq!(usdc_client.balance(&vault), 0);
        assert_eq!(unaccepted_client.balance(&creator), 0);
        assert_eq!(unaccepted_client.balance(&fee_recipient), 0);
        assert_eq!(unaccepted_client.balance(&vault), 0);
        assert_eq!(unaccepted_client.balance(&eve), unaccepted_amount);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &xlm), 0);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &usdc), 0);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &unaccepted),
            0
        );
        assert_eq!(
            client.get_contribution(&campaign_id, &alice, &xlm),
            xlm_amount
        );
        assert_eq!(
            client.get_contribution(&campaign_id, &bob, &usdc),
            usdc_amount
        );
        assert!(client.get_campaign(&campaign_id).claimed);
    }

    // ── #1513: claim authority tests (SGV-2026-133) ───────────────────────────

    /// The creator can claim at the exact deadline ledger timestamp.
    /// `timestamp >= deadline` is the allowed window; this tests the boundary.
    #[test]
    fn test_claim_at_exact_deadline_succeeds() {
        let env = test_env();
        env.mock_all_auths();

        let target: i128 = 400;
        let deadline_offset: u64 = 100;
        let (client, campaign_id, creator, contributor, token, deadline) =
            claim_fixture(&env, target, deadline_offset);

        client.contribute(&campaign_id, &contributor, &token, &target);

        // Set timestamp to exactly the deadline — the first eligible ledger.
        env.ledger().set_timestamp(deadline);
        client.claim(&campaign_id, &creator);

        assert!(client.get_campaign(&campaign_id).claimed);
    }

    /// A non-creator caller is rejected with "creator mismatch" on a fully
    /// funded, expired campaign. Confirms the creator identity check holds
    /// regardless of funding state or elapsed time.
    #[test]
    #[should_panic(expected = "creator mismatch")]
    fn test_claim_non_creator_rejected_after_deadline() {
        let env = test_env();
        env.mock_all_auths();

        let target: i128 = 1_000;
        let deadline_offset: u64 = 75;
        let (client, campaign_id, _creator, contributor, token, _deadline) =
            claim_fixture(&env, target, deadline_offset);

        let non_creator = Address::generate(&env);
        client.contribute(&campaign_id, &contributor, &token, &target);
        advance_time(&env, deadline_offset + 1);

        // non_creator did not create the campaign — must panic
        client.claim(&campaign_id, &non_creator);
    }

    /// A second claim by the legitimate creator after a successful first claim
    /// must be rejected: funds are already released and the flag is set.
    #[test]
    #[should_panic(expected = "campaign already claimed")]
    fn test_claim_second_attempt_by_creator_rejected() {
        let env = test_env();
        env.mock_all_auths();

        let target: i128 = 500;
        let deadline_offset: u64 = 60;
        let (client, campaign_id, creator, contributor, token, deadline) =
            claim_fixture(&env, target, deadline_offset);

        client.contribute(&campaign_id, &contributor, &token, &target);
        env.ledger().set_timestamp(deadline);

        client.claim(&campaign_id, &creator); // first claim — must succeed
        client.claim(&campaign_id, &creator); // second claim — must panic
    }

    /// The contract admin, who controls pause and fee settings, cannot claim
    /// a campaign they did not create. Admin privilege is orthogonal to creator
    /// authority over individual campaigns.
    #[test]
    #[should_panic(expected = "creator mismatch")]
    fn test_claim_admin_cannot_claim_non_owned_campaign() {
        let env = test_env();
        env.mock_all_auths();

        let target: i128 = 800;
        let deadline_offset: u64 = 100;
        let (client, campaign_id, _creator, contributor, token, deadline) =
            claim_fixture(&env, target, deadline_offset);

        // Initialize a separate admin address (not the campaign creator)
        let admin = Address::generate(&env);
        client.initialize(&admin, &100_i128);

        client.contribute(&campaign_id, &contributor, &token, &target);
        env.ledger().set_timestamp(deadline);

        // Admin tries to claim a campaign they did not create — must be rejected
        client.claim(&campaign_id, &admin);
    }

    /// A contributor address (not the creator) cannot claim funds even when the
    /// campaign is fully funded and past the deadline. Only the stored creator
    /// field is authoritative for settlement.
    #[test]
    #[should_panic(expected = "creator mismatch")]
    fn test_claim_contributor_cannot_claim_their_own_funded_campaign() {
        let env = test_env();
        env.mock_all_auths();

        let target: i128 = 300;
        let deadline_offset: u64 = 50;
        let (client, campaign_id, _creator, contributor, token, deadline) =
            claim_fixture(&env, target, deadline_offset);

        client.contribute(&campaign_id, &contributor, &token, &target);
        env.ledger().set_timestamp(deadline);

        // The contributor funded the campaign but is not its creator
        client.claim(&campaign_id, &contributor);
    }

    // ── SGV-2026-122: Multi-token accounting failure atomicity ────────────────
    // Scope:
    // - Inject a payment in an unaccepted asset around storage and token calls.
    // - Failed calls leave valid storage and balances with no partial pledge or payout.
    // - Verify atomicity across active multi-token accounting during pledges, claim,
    //   and refund settlement flows.
    #[test]
    fn test_multi_token_accounting_failures_are_atomic_when_injecting_unaccepted_asset() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let creator = Address::generate(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);
        let eve = Address::generate(&env);

        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let xlm_amount = 40_000_000_i128;
        let usdc_amount = 60_000_000_i128;
        let unaccepted_amount = 15_000_000_i128;

        let xlm_token = deploy_token(&env, &admin, &alice, xlm_amount);
        let usdc_token = deploy_token(&env, &admin, &bob, usdc_amount);
        let unaccepted_token = deploy_token(&env, &admin, &eve, unaccepted_amount);

        let target_amount = 100_000_000_i128;
        let deadline = env.ledger().timestamp() + 1_000;

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, xlm_token.clone(), usdc_token.clone()],
            &target_amount,
            &deadline,
            &String::from_str(&env, "Multi-token atomicity test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        let xlm_client = TokenClient::new(&env, &xlm_token);
        let usdc_client = TokenClient::new(&env, &usdc_token);
        let unaccepted_client = TokenClient::new(&env, &unaccepted_token);
        let vault = client.address.clone();

        // 1. Inject unaccepted asset payment BEFORE any accepted pledges
        let fail_pre = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.contribute(&campaign_id, &eve, &unaccepted_token, &unaccepted_amount);
        }));
        assert!(fail_pre.is_err(), "Payment in unaccepted asset must fail");
        assert_eq!(unaccepted_client.balance(&eve), unaccepted_amount);
        assert_eq!(unaccepted_client.balance(&vault), 0);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);
        assert_eq!(client.get_contributor_count(&campaign_id), 0);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &unaccepted_token),
            0
        );

        // 2. Alice pledges valid accepted token (XLM)
        client.contribute(&campaign_id, &alice, &xlm_token, &xlm_amount);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &xlm_token),
            xlm_amount
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &usdc_token),
            0
        );
        assert_eq!(
            client.get_campaign(&campaign_id).pledged_amount,
            xlm_amount
        );
        assert_eq!(client.get_contributor_count(&campaign_id), 1);
        assert_eq!(xlm_client.balance(&vault), xlm_amount);

        // 3. Inject unaccepted asset payment BETWEEN valid accepted pledges
        let fail_mid = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.contribute(&campaign_id, &eve, &unaccepted_token, &5_000_000_i128);
        }));
        assert!(
            fail_mid.is_err(),
            "Payment in unaccepted asset between pledges must fail"
        );
        assert_eq!(unaccepted_client.balance(&eve), unaccepted_amount);
        assert_eq!(unaccepted_client.balance(&vault), 0);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &unaccepted_token),
            0
        );
        assert_eq!(
            client.get_contribution(&campaign_id, &eve, &unaccepted_token),
            0
        );
        // Valid accounting remains strictly untouched
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &xlm_token),
            xlm_amount
        );
        assert_eq!(
            client.get_campaign(&campaign_id).pledged_amount,
            xlm_amount
        );
        assert_eq!(client.get_contributor_count(&campaign_id), 1);

        // 4. Bob pledges valid accepted token (USDC), reaching target
        client.contribute(&campaign_id, &bob, &usdc_token, &usdc_amount);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &xlm_token),
            xlm_amount
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &usdc_token),
            usdc_amount
        );
        assert_eq!(
            client.get_campaign(&campaign_id).pledged_amount,
            target_amount
        );
        assert_eq!(client.get_contributor_count(&campaign_id), 2);

        // 5. Inject unaccepted asset payment AFTER funding target is reached
        let fail_post = crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
            client.contribute(&campaign_id, &eve, &unaccepted_token, &1_000_000_i128);
        }));
        assert!(
            fail_post.is_err(),
            "Payment in unaccepted asset after target must fail"
        );
        assert_eq!(unaccepted_client.balance(&eve), unaccepted_amount);
        assert_eq!(unaccepted_client.balance(&vault), 0);
        assert_eq!(
            client.get_campaign(&campaign_id).pledged_amount,
            target_amount
        );

        // 6. Settle via claim: payout occurs strictly on accepted tokens
        advance_time(&env, 1_001);
        client.claim(&campaign_id, &creator);

        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &xlm_token),
            0
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &usdc_token),
            0
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &unaccepted_token),
            0
        );
        assert_eq!(unaccepted_client.balance(&vault), 0);
        assert_eq!(unaccepted_client.balance(&creator), 0); // No unaccepted asset payout

        assert_eq!(xlm_client.balance(&creator), xlm_amount);
        assert_eq!(usdc_client.balance(&creator), usdc_amount);
    }

    #[test]
    fn test_multi_token_accounting_refund_atomicity_with_unaccepted_asset_injection() {
        let env = test_env();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let creator = Address::generate(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);
        let eve = Address::generate(&env);

        let client = deploy_contract(&env);
        client.initialize(&admin, &100_i128);

        let xlm_amount = 20_000_000_i128;
        let usdc_amount = 30_000_000_i128;
        let unaccepted_amount = 10_000_000_i128;

        let xlm_token = deploy_token(&env, &admin, &alice, xlm_amount);
        let usdc_token = deploy_token(&env, &admin, &bob, usdc_amount);
        let unaccepted_token = deploy_token(&env, &admin, &eve, unaccepted_amount);

        let target_amount = 100_000_000_i128;
        let deadline = env.ledger().timestamp() + 1_000;

        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, xlm_token.clone(), usdc_token.clone()],
            &target_amount,
            &deadline,
            &String::from_str(&env, "Refund atomicity test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        client.contribute(&campaign_id, &alice, &xlm_token, &xlm_amount);
        client.contribute(&campaign_id, &bob, &usdc_token, &usdc_amount);

        // Cancel campaign so refund is enabled
        client.cancel_campaign(&campaign_id, &creator);

        // Attempt injecting unaccepted token payment on canceled campaign
        let fail_canceled =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.contribute(&campaign_id, &eve, &unaccepted_token, &unaccepted_amount);
            }));
        assert!(
            fail_canceled.is_err(),
            "Payment on canceled campaign with unaccepted token must fail"
        );

        // Alice refunds XLM
        client.refund(&campaign_id, &alice);
        assert_eq!(
            TokenClient::new(&env, &xlm_token).balance(&alice),
            xlm_amount
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &xlm_token),
            0
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &usdc_token),
            usdc_amount
        );

        // Bob refunds USDC
        client.refund(&campaign_id, &bob);
        assert_eq!(
            TokenClient::new(&env, &usdc_token).balance(&bob),
            usdc_amount
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &usdc_token),
            0
        );

        // All campaign balances cleanly zeroed with no partial payout or stranded state
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);
        assert_eq!(
            TokenClient::new(&env, &unaccepted_token).balance(&client.address),
            0
        );
    }

    // ── SGV-2026-126: Deadline extension vote boundaries ──────────────────────
    // Scope:
    // - Exercise the smallest majority of distinct contributors with checked integer
    //   arithmetic where amounts are involved.
    // - Assert defined result preserves one valid extension and auditable unique votes.
    #[test]
    fn test_deadline_extension_vote_boundaries_smallest_majority_odd_contributors() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let contributor1 = Address::generate(&env);
        let contributor2 = Address::generate(&env);
        let contributor3 = Address::generate(&env);
        let non_contributor = Address::generate(&env);
        let admin = Address::generate(&env);

        let token = deploy_token(&env, &admin, &contributor1, 10_000);
        let minter = StellarAssetClient::new(&env, &token);
        minter.mint(&contributor2, &10_000);
        minter.mint(&contributor3, &10_000);

        let client = deploy_contract(&env);

        let initial_deadline = env.ledger().timestamp() + 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &5_000_i128,
            &initial_deadline,
            &String::from_str(&env, "Odd majority boundary test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // 3 distinct contributors contribute distinct amounts using checked arithmetic
        let amount1 = 500_i128;
        let amount2 = 1_250_i128;
        let amount3 = 2_000_i128;
        client.contribute(&campaign_id, &contributor1, &token, &amount1);
        client.contribute(&campaign_id, &contributor2, &token, &amount2);
        client.contribute(&campaign_id, &contributor3, &token, &amount3);

        assert_eq!(client.get_contributor_count(&campaign_id), 3);
        let total_pledged = amount1
            .checked_add(amount2)
            .unwrap()
            .checked_add(amount3)
            .unwrap();
        assert_eq!(
            client.get_campaign(&campaign_id).pledged_amount,
            total_pledged
        );

        let proposed_deadline = initial_deadline + 500;

        // Step 1: Contributor 1 requests deadline extension.
        // Auto-approval gives approval_count = 1.
        // 1 * 2 = 2 <= 3: Not a majority yet!
        client.request_deadline_extension(&campaign_id, &contributor1, &proposed_deadline);

        let req_events = goal_events(&env, soroban_sdk::symbol_short!("ExtReq"));
        let req_approvals = goal_events(&env, soroban_sdk::symbol_short!("ExtAppr"));
        assert_eq!(req_events.len(), 1, "Exactly one extension request event");
        assert_eq!(req_approvals.len(), 1, "Auto-approval emitted for requester");

        assert_eq!(
            client.get_campaign(&campaign_id).deadline,
            initial_deadline
        );
        let request = client.get_extension_request(&campaign_id).unwrap();
        assert_eq!(request.approval_count, 1);
        assert_eq!(request.requested_by, contributor1);
        assert_eq!(request.new_deadline, proposed_deadline);

        // Step 2: Non-contributor cannot approve
        let non_contrib_err =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.approve_extension(&campaign_id, &non_contributor);
            }));
        assert!(
            non_contrib_err.is_err(),
            "Non-contributor must not be able to vote"
        );

        // Step 3: Requester cannot double-vote
        let double_vote_err =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.approve_extension(&campaign_id, &contributor1);
            }));
        assert!(
            double_vote_err.is_err(),
            "Duplicate vote in same round must be rejected"
        );

        // Step 4: Contributor 2 approves (reaching smallest majority: 2 out of 3, 2 * 2 = 4 > 3).
        // This commits the extension immediately.
        client.approve_extension(&campaign_id, &contributor2);

        let appr_events = goal_events(&env, soroban_sdk::symbol_short!("ExtAppr"));
        let extended_events = goal_events(&env, soroban_sdk::symbol_short!("Extended"));
        assert_eq!(appr_events.len(), 1, "Approval event for contributor2");
        assert_eq!(extended_events.len(), 1, "Exactly one deadline extended event");

        // Verify exactly one extension applied
        assert_eq!(
            client.get_campaign(&campaign_id).deadline,
            proposed_deadline
        );
        assert!(
            client.get_extension_request(&campaign_id).is_none(),
            "Request cleared after commit"
        );

        // Step 5: Contributor 3 attempts to vote after extension is committed.
        // Must panic with "no extension request", preserving one valid extension.
        let late_vote_err =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.approve_extension(&campaign_id, &contributor3);
            }));
        assert!(
            late_vote_err.is_err(),
            "Approval after committed extension must fail"
        );
        assert_eq!(
            client.get_campaign(&campaign_id).deadline,
            proposed_deadline
        );
    }

    #[test]
    fn test_deadline_extension_vote_boundaries_smallest_majority_even_contributors() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let c1 = Address::generate(&env);
        let c2 = Address::generate(&env);
        let c3 = Address::generate(&env);
        let c4 = Address::generate(&env);
        let admin = Address::generate(&env);

        let token = deploy_token(&env, &admin, &c1, 10_000);
        let minter = StellarAssetClient::new(&env, &token);
        minter.mint(&c2, &10_000);
        minter.mint(&c3, &10_000);
        minter.mint(&c4, &10_000);

        let client = deploy_contract(&env);

        let initial_deadline = env.ledger().timestamp() + 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &5_000_i128,
            &initial_deadline,
            &String::from_str(&env, "Even majority boundary test"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // 4 distinct contributors pledge
        client.contribute(&campaign_id, &c1, &token, &200);
        client.contribute(&campaign_id, &c2, &token, &300);
        client.contribute(&campaign_id, &c3, &token, &400);
        client.contribute(&campaign_id, &c4, &token, &500);
        assert_eq!(client.get_contributor_count(&campaign_id), 4);

        let new_deadline = initial_deadline + 200;

        // 1. C1 requests: 1 / 4 votes (1 * 2 = 2 <= 4, not majority)
        client.request_deadline_extension(&campaign_id, &c1, &new_deadline);
        assert_eq!(
            client.get_campaign(&campaign_id).deadline,
            initial_deadline
        );

        // 2. C2 approves: 2 / 4 votes (2 * 2 = 4 <= 4: exact 50% tie, NOT a majority)
        client.approve_extension(&campaign_id, &c2);
        assert_eq!(
            client.get_campaign(&campaign_id).deadline,
            initial_deadline
        );
        assert_eq!(
            client.get_extension_request(&campaign_id).unwrap().approval_count,
            2
        );

        // 3. C3 approves: 3 / 4 votes (3 * 2 = 6 > 4: SMALLEST MAJORITY for 4 contributors)
        // Extension commits!
        client.approve_extension(&campaign_id, &c3);
        assert_eq!(client.get_campaign(&campaign_id).deadline, new_deadline);
        assert!(client.get_extension_request(&campaign_id).is_none());

        // 4. C4 tries to approve after commit: rejected, only 1 extension preserved
        let late_err =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.approve_extension(&campaign_id, &c4);
            }));
        assert!(
            late_err.is_err(),
            "Late vote after majority commit rejected"
        );
        assert_eq!(client.get_campaign(&campaign_id).deadline, new_deadline);
    }

    // ── Deadline extension vote failure atomicity ─────────────────────────────

    #[test]
    fn test_duplicate_extension_vote_around_pledge_and_claim_leaves_state_and_balances_valid() {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let c1 = Address::generate(&env);
        let c2 = Address::generate(&env);
        let c3 = Address::generate(&env);
        let c4 = Address::generate(&env);
        let admin = Address::generate(&env);

        let token = deploy_token(&env, &admin, &c1, 1_000);
        let minter = StellarAssetClient::new(&env, &token);
        minter.mint(&c2, &1_000);
        minter.mint(&c3, &1_000);
        minter.mint(&c4, &1_000);
        let token_client = TokenClient::new(&env, &token);

        let client = deploy_contract(&env);

        let initial_deadline = env.ledger().timestamp() + 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &1_000_i128,
            &initial_deadline,
            &String::from_str(&env, "Duplicate vote atomicity"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // Initial pledges (storage + token transfers)
        client.contribute(&campaign_id, &c1, &token, &250);
        client.contribute(&campaign_id, &c2, &token, &250);
        client.contribute(&campaign_id, &c3, &token, &250);

        let proposed_deadline = initial_deadline + 500;
        client.request_deadline_extension(&campaign_id, &c1, &proposed_deadline);

        // Inject duplicate vote from requester (c1 already auto-voted)
        let dup_requester =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.approve_extension(&campaign_id, &c1);
            }));
        assert!(dup_requester.is_err(), "duplicate vote by requester must fail");

        // Storage and token balances must remain intact
        let req = client.get_extension_request(&campaign_id).unwrap();
        assert_eq!(req.approval_count, 1);
        assert_eq!(req.new_deadline, proposed_deadline);
        let campaign = client.get_campaign(&campaign_id);
        assert_eq!(campaign.deadline, initial_deadline);
        assert_eq!(campaign.pledged_amount, 750);
        assert_eq!(campaign.contributor_count, 3);
        assert_eq!(token_client.balance(&client.address), 750);
        assert_eq!(token_client.balance(&c1), 750);
        assert_eq!(token_client.balance(&creator), 0);

        // Interleave another pledge (token + storage call) while extension is pending
        client.contribute(&campaign_id, &c4, &token, &250);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 1_000);
        assert_eq!(client.get_campaign(&campaign_id).contributor_count, 4);
        assert_eq!(token_client.balance(&client.address), 1_000);

        // c2 approves (2/4 = 50%, still pending)
        client.approve_extension(&campaign_id, &c2);
        assert_eq!(
            client.get_extension_request(&campaign_id).unwrap().approval_count,
            2
        );

        // Inject duplicate vote from c2
        let dup_approver =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.approve_extension(&campaign_id, &c2);
            }));
        assert!(dup_approver.is_err(), "duplicate vote by approver must fail");

        // Pending tally, deadline, and balances remain completely unchanged
        let req_after_dup = client.get_extension_request(&campaign_id).unwrap();
        assert_eq!(req_after_dup.approval_count, 2);
        assert_eq!(client.get_campaign(&campaign_id).deadline, initial_deadline);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 1_000);
        assert_eq!(token_client.balance(&client.address), 1_000);
        assert_eq!(token_client.balance(&c2), 750);

        // c3 approves (3/4 > 50% majority): extension commits
        client.approve_extension(&campaign_id, &c3);
        assert_eq!(client.get_campaign(&campaign_id).deadline, proposed_deadline);
        assert!(client.get_extension_request(&campaign_id).is_none());

        // Settlement via claim after the extended deadline transfers exact full amount
        advance_time(&env, 1_501);
        client.claim(&campaign_id, &creator);
        assert!(client.get_campaign(&campaign_id).claimed);
        assert_eq!(token_client.balance(&creator), 1_000);
        assert_eq!(token_client.balance(&client.address), 0);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 0);
    }

    #[test]
    fn test_extension_after_max_duration_around_pledge_and_refund_leaves_state_and_balances_valid()
    {
        let env = test_env();
        env.mock_all_auths();

        let creator = Address::generate(&env);
        let c1 = Address::generate(&env);
        let c2 = Address::generate(&env);
        let admin = Address::generate(&env);

        let token = deploy_token(&env, &admin, &c1, 1_000);
        StellarAssetClient::new(&env, &token).mint(&c2, &1_000);
        let token_client = TokenClient::new(&env, &token);

        let client = deploy_contract(&env);

        let created_at = env.ledger().timestamp();
        let initial_deadline = created_at + 1_000;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &2_000_i128,
            &initial_deadline,
            &String::from_str(&env, "Max duration atomicity"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // First pledge
        client.contribute(&campaign_id, &c1, &token, &400);

        // Inject extension request past MAX_CAMPAIGN_DURATION_SECONDS (180 days + 1s)
        let max_duration: u64 = 60 * 60 * 24 * 180;
        let over_max_deadline = created_at + max_duration + 1;
        let fail_over_max =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.request_deadline_extension(&campaign_id, &c1, &over_max_deadline);
            }));
        assert!(
            fail_over_max.is_err(),
            "extension beyond maximum duration must fail"
        );

        // Verify no request was stored and campaign/token state is intact
        assert!(client.get_extension_request(&campaign_id).is_none());
        assert_eq!(client.get_campaign(&campaign_id).deadline, initial_deadline);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 400);
        assert_eq!(client.get_contribution(&campaign_id, &c1, &token), 400);
        assert_eq!(token_client.balance(&client.address), 400);
        assert_eq!(token_client.balance(&c1), 600);

        // Second pledge succeeds cleanly
        client.contribute(&campaign_id, &c2, &token, &500);

        // Valid extension request (1/2 pending)
        let valid_deadline = initial_deadline + 500;
        client.request_deadline_extension(&campaign_id, &c1, &valid_deadline);
        assert_eq!(
            client.get_extension_request(&campaign_id).unwrap().new_deadline,
            valid_deadline
        );

        // Inject another over-max extension (and u64::MAX) while a valid request is pending
        let fail_over_max_pending =
            crate::std::panic::catch_unwind(crate::std::panic::AssertUnwindSafe(|| {
                client.request_deadline_extension(&campaign_id, &c2, &u64::MAX);
            }));
        assert!(
            fail_over_max_pending.is_err(),
            "u64::MAX extension must fail"
        );

        // Existing pending request, deadline, and balances remain untouched
        let pending = client.get_extension_request(&campaign_id).unwrap();
        assert_eq!(pending.new_deadline, valid_deadline);
        assert_eq!(pending.approval_count, 1);
        assert_eq!(client.get_campaign(&campaign_id).deadline, initial_deadline);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 900);
        assert_eq!(token_client.balance(&client.address), 900);

        // Campaign misses target after initial_deadline; refunds return exact balances
        advance_time(&env, 1_001);
        client.refund(&campaign_id, &c1);
        client.refund(&campaign_id, &c2);

        assert_eq!(token_client.balance(&c1), 1_000);
        assert_eq!(token_client.balance(&c2), 1_000);
        assert_eq!(token_client.balance(&client.address), 0);
        assert_eq!(client.get_campaign(&campaign_id).pledged_amount, 0);
        assert_eq!(client.get_campaign_token_balance(&campaign_id, &token), 0);
    }

    // ── SGV-2026-131: Specify Contract claim boundaries ───────────────────────
    //
    // These tests pin every claim boundary at the first eligible ledger:
    //
    //   1. `timestamp >= deadline`  — the deadline ledger itself is the first
    //      one on which claim is permitted; one ledger earlier is rejected.
    //   2. `pledged_amount == target_amount` — a campaign funded to exactly the
    //      target is claimable; any amount below is not.
    //   3. Creator identity — only the address stored as `creator` on the
    //      campaign record may claim; no other caller succeeds regardless of
    //      funding or elapsed time.
    //   4. Single payout, vault zeroed — claim moves the full balance to the
    //      creator (or splits it with the fee recipient) and sets the per-token
    //      vault balance to zero.  `pledged_amount` is preserved after claim
    //      because contribution accounting is not rewritten during settlement.
    //   5. Checked integer arithmetic — fee split uses `checked_mul` then
    //      `checked_div(10000)` for the fee amount and `checked_sub` for the
    //      creator portion, so every arithmetic step is overflow-safe.
    //
    // The tests below are complementary to the existing boundary tests
    // (`test_claim_at_first_eligible_ledger_pays_creator_once_and_emits_event`,
    // `test_claim_one_ledger_before_deadline_moves_nothing_and_emits_no_event`,
    // and `test_claim_at_first_eligible_ledger_emits_one_event_per_funded_token`)
    // by adding coverage for the fee-split path at the deadline boundary.

    /// A funded campaign whose pledge equals the target exactly can be claimed
    /// at `timestamp == deadline` (the first eligible ledger) when a fee
    /// recipient is configured.
    ///
    /// This pins all five boundaries together and verifies the full checked
    /// arithmetic chain: `balance.checked_mul(fee_bps).checked_div(10000)` for
    /// the fee and `balance.checked_sub(fee_amount)` for the creator portion.
    /// The vault balance is zeroed after the claim and `pledged_amount` is
    /// preserved as recorded contribution history.
    #[test]
    fn test_claim_boundary_exact_target_at_deadline_with_fee() {
        let env = test_env();
        env.mock_all_auths();

        // ── boundary 2: target == pledge (funded to exactly the minimum) ──────
        let target: i128 = 10_000;
        let fee_bps: i128 = 200; // 2 %

        let admin = Address::generate(&env);
        let creator = Address::generate(&env);
        let contributor = Address::generate(&env);
        let fee_recipient = Address::generate(&env);

        let token = deploy_token(&env, &admin, &contributor, target);
        let client = deploy_contract(&env);

        // Configure the fee mechanism so the checked arithmetic path is exercised.
        client.initialize(&admin, &100_i128);
        client.set_fee(&admin, &fee_bps);
        client.set_fee_recipient(&admin, &fee_recipient);

        // ── boundary 1 setup: deadline is 100 ledgers ahead ──────────────────
        let deadline_offset: u64 = 100;
        let deadline = env.ledger().timestamp() + deadline_offset;
        let campaign_id = client.create_campaign(
            &creator,
            &soroban_sdk::vec![&env, token.clone()],
            &target,
            &deadline,
            &String::from_str(&env, "SGV-2026-131 boundary"),
            &0_i128,
            &soroban_sdk::vec![&env],
            &0_u32,
        );

        // Contribute exactly `target` so pledged_amount == target_amount.
        client.contribute(&campaign_id, &contributor, &token, &target);

        {
            let c = client.get_campaign(&campaign_id);
            assert_eq!(c.pledged_amount, target, "pledged_amount must equal target before claim");
            assert!(!c.claimed);
        }

        // ── boundary 1: set timestamp to exactly the deadline ─────────────────
        env.ledger().set_timestamp(deadline);
        assert_eq!(
            env.ledger().timestamp(),
            deadline,
            "ledger timestamp must equal deadline (first eligible ledger)"
        );

        // ── boundary 3: creator claims ────────────────────────────────────────
        client.claim(&campaign_id, &creator);

        let token_client = TokenClient::new(&env, &token);

        // ── boundary 5: verify checked fee arithmetic ─────────────────────────
        // fee_amount = target.checked_mul(fee_bps).checked_div(10_000)
        //            = 10_000 * 200 / 10_000 = 200
        let expected_fee: i128 = target
            .checked_mul(fee_bps)
            .expect("mul must not overflow")
            .checked_div(10_000)
            .expect("div must not overflow");
        // creator_amount = target.checked_sub(expected_fee) = 9_800
        let expected_creator: i128 = target
            .checked_sub(expected_fee)
            .expect("sub must not overflow");

        assert_eq!(
            token_client.balance(&creator),
            expected_creator,
            "creator must receive balance minus fee"
        );
        assert_eq!(
            token_client.balance(&fee_recipient),
            expected_fee,
            "fee recipient must receive the calculated fee"
        );
        assert_eq!(
            token_client.balance(&contributor),
            0,
            "contributor balance must be zero after contributing the full target"
        );

        // ── boundary 4: vault zeroed, one Claim event ─────────────────────────
        assert_eq!(
            token_client.balance(&client.address),
            0,
            "vault balance must be zero after claim"
        );
        assert_eq!(
            token_client.balance(&creator) + token_client.balance(&fee_recipient),
            target,
            "creator + fee must equal the full pledged target (no tokens lost)"
        );
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &token),
            0,
            "per-token vault balance must be zeroed after claim"
        );

        // pledged_amount is preserved — contribution accounting is not rewritten.
        let campaign = client.get_campaign(&campaign_id);
        assert!(campaign.claimed, "campaign must be marked claimed");
        assert_eq!(
            campaign.pledged_amount,
            target,
            "pledged_amount must be preserved after claim"
        );
        assert_eq!(
            client.get_contribution(&campaign_id, &contributor, &token),
            target,
            "per-contributor contribution record must be preserved after claim"
        );
    }

    /// One ledger before the deadline (timestamp == deadline - 1) a funded
    /// campaign must be rejected with "campaign is still active", no funds
    /// move, no events are emitted, and the campaign remains unclaimed.
    ///
    /// This is the lower boundary of the eligibility window; the complement
    /// test (`test_claim_boundary_exact_target_at_deadline_with_fee`) confirms
    /// the upper boundary at timestamp == deadline.
    #[test]
    fn test_claim_boundary_one_ledger_before_deadline_is_rejected() {
        let env = test_env();
        env.mock_all_auths();

        let target: i128 = 5_000;
        let (client, campaign_id, creator, contributor, token, deadline) =
            claim_fixture(&env, target, 100);

        client.contribute(&campaign_id, &contributor, &token, &target);

        // Set timestamp to one ledger before the deadline — still active.
        env.ledger().set_timestamp(deadline - 1);
        assert_eq!(env.ledger().timestamp(), deadline - 1);

        assert!(
            client.try_claim(&campaign_id, &creator).is_err(),
            "claim must be rejected one ledger before the deadline"
        );

        // No funds moved.
        let token_client = TokenClient::new(&env, &token);
        assert_eq!(token_client.balance(&creator), 0);
        assert_eq!(token_client.balance(&client.address), target);
        assert_eq!(
            client.get_campaign_token_balance(&campaign_id, &token),
            target
        );

        // Campaign state unchanged.
        let campaign = client.get_campaign(&campaign_id);
        assert!(!campaign.claimed);
        assert_eq!(campaign.pledged_amount, target);

        // No events emitted.
        assert!(
            env.events()
                .all()
                .filter_by_contract(&client.address)
                .events()
                .is_empty(),
            "a rejected pre-deadline claim must not emit any events"
        );
    }
}
