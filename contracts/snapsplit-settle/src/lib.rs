#![no_std]
//! SnapSplit settle: group checkout where everyone pays or nobody does.
//!
//! One call moves every buyer's share straight from that buyer to the
//! merchant. The contract never holds funds, so there is no escrow.
//! Each buyer authorizes only their own share of one specific deal
//! (deal_id, merchant, token, amount, expires_ledger), following the
//! multi-party auth pattern of stellar/soroban-examples atomic_swap.
//! If any check, authorization, or transfer fails, the whole call
//! reverts and no balance changes.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    Env, IntoVal, Vec,
};

/// Same cap as the classic SnapSplit flow (20 signatures minus the coordinator).
pub const MAX_BUYERS: u32 = 19;

/// Keep the "settled" marker alive for about 30 days (5 s ledgers), and
/// extend it whenever it drops under about 7 days. Far longer than any
/// deal's expires_ledger window, so a settled deal_id cannot be replayed
/// while its buyers' signatures could still be valid.
const DAY_IN_LEDGERS: u32 = 17_280;
const SETTLED_TTL_THRESHOLD: u32 = 7 * DAY_IN_LEDGERS;
const SETTLED_TTL_EXTEND_TO: u32 = 30 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    LengthMismatch = 1,
    InvalidBuyerCount = 2,
    NonPositiveAmount = 3,
    DuplicateBuyer = 4,
    Expired = 5,
    AlreadySettled = 6,
    AmountOverflow = 7,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Settled(BytesN<32>),
}

/// Emitted once per successful settlement.
/// Topics: ("settled", deal_id). Data: { merchant, total, buyer_count }.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Settled {
    #[topic]
    pub deal_id: BytesN<32>,
    pub merchant: Address,
    pub total: i128,
    pub buyer_count: u32,
}

#[contract]
pub struct SnapSplitSettle;

#[contractimpl]
impl SnapSplitSettle {
    /// Settle one group deal. Every buyer pays their own amount to the
    /// merchant, or nobody pays.
    pub fn settle(
        env: Env,
        deal_id: BytesN<32>,
        merchant: Address,
        token: Address,
        buyers: Vec<Address>,
        amounts: Vec<i128>,
        expires_ledger: u32,
    ) -> Result<i128, Error> {
        // 1. Shape checks.
        let n = buyers.len();
        if n != amounts.len() {
            return Err(Error::LengthMismatch);
        }
        if n == 0 || n > MAX_BUYERS {
            return Err(Error::InvalidBuyerCount);
        }
        let mut total: i128 = 0;
        for i in 0..n {
            let amount = amounts.get_unchecked(i);
            if amount <= 0 {
                return Err(Error::NonPositiveAmount);
            }
            total = total.checked_add(amount).ok_or(Error::AmountOverflow)?;
            let buyer = buyers.get_unchecked(i);
            for j in (i + 1)..n {
                if buyer == buyers.get_unchecked(j) {
                    return Err(Error::DuplicateBuyer);
                }
            }
        }

        // 2. Time and replay checks.
        if env.ledger().sequence() > expires_ledger {
            return Err(Error::Expired);
        }
        let key = DataKey::Settled(deal_id.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::AlreadySettled);
        }

        // 3. Mark settled before moving money, so a re-entrant token
        //    could not settle the same deal twice inside one call.
        env.storage().persistent().set(&key, &true);
        env.storage()
            .persistent()
            .extend_ttl(&key, SETTLED_TTL_THRESHOLD, SETTLED_TTL_EXTEND_TO);

        // 4. Each buyer approves exactly their own share of this deal,
        //    then pays the merchant directly. Funds never touch this contract.
        let token_client = token::Client::new(&env, &token);
        for i in 0..n {
            let buyer = buyers.get_unchecked(i);
            let amount = amounts.get_unchecked(i);
            buyer.require_auth_for_args(
                (
                    deal_id.clone(),
                    merchant.clone(),
                    token.clone(),
                    amount,
                    expires_ledger,
                )
                    .into_val(&env),
            );
            token_client.transfer(&buyer, &merchant, &amount);
        }

        Settled {
            deal_id,
            merchant,
            total,
            buyer_count: n,
        }
        .publish(&env);

        Ok(total)
    }

    /// True if this deal_id has already settled.
    pub fn is_settled(env: Env, deal_id: BytesN<32>) -> bool {
        env.storage().persistent().has(&DataKey::Settled(deal_id))
    }
}

mod test;
