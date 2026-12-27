#![cfg(test)]
extern crate std;

use super::*;
use soroban_sdk::{Event,
    symbol_short,
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Events, Ledger},
    token, vec, Address, Env, IntoVal,
};

struct Setup<'a> {
    env: Env,
    contract: SnapSplitSettleClient<'a>,
    token: token::Client<'a>,
    token_admin: token::StellarAssetClient<'a>,
    merchant: Address,
}

fn setup<'a>() -> Setup<'a> {
    let env = Env::default();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin);
    let token = token::Client::new(&env, &sac.address());
    let token_admin = token::StellarAssetClient::new(&env, &sac.address());
    let contract_id = env.register(SnapSplitSettle, ());
    let contract = SnapSplitSettleClient::new(&env, &contract_id);
    let merchant = Address::generate(&env);
    Setup { env, contract, token, token_admin, merchant }
}

fn deal(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

// The 8 auth args a buyer signs: deal, merchant, token, own amount,
// full-group hash, buyer count, total, expiry.
fn auth_args(
    s: &Setup,
    id: &BytesN<32>,
    buyers: &Vec<Address>,
    amounts: &Vec<i128>,
    amount: i128,
    expires: u32,
) -> soroban_sdk::Vec<soroban_sdk::Val> {
    let total: i128 = amounts.iter().sum();
    (
        id.clone(),
        s.merchant.clone(),
        s.token.address.clone(),
        amount,
        compute_group_hash(&s.env, buyers, amounts),
        buyers.len(),
        total,
        expires,
    )
        .into_val(&s.env)
}

fn balances(s: &Setup, buyers: &Vec<Address>) -> std::vec::Vec<i128> {
    let mut out = std::vec::Vec::new();
    for b in buyers.iter() {
        out.push(s.token.balance(&b));
    }
    out.push(s.token.balance(&s.merchant));
    out.push(s.token.balance(&s.contract.address));
    out
}

#[test]
fn happy_path_three_buyers_merchant_gets_total() {
    let s = setup();
    s.env.mock_all_auths();
    let buyers = vec![
        &s.env,
        Address::generate(&s.env),
        Address::generate(&s.env),
        Address::generate(&s.env),
    ];
    for b in buyers.iter() {
        s.token_admin.mint(&b, &1_000);
    }
    let amounts = vec![&s.env, 100_i128, 250, 650];
    let id = deal(&s.env, 1);

    assert!(!s.contract.is_settled(&id));
    let total = s.contract.settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert_eq!(total, 1_000);
    // events().all() only covers the last invocation, so read it before any other call.
    let events = s.env.events().all().filter_by_contract(&s.contract.address);

    assert_eq!(s.token.balance(&buyers.get_unchecked(0)), 900);
    assert_eq!(s.token.balance(&buyers.get_unchecked(1)), 750);
    assert_eq!(s.token.balance(&buyers.get_unchecked(2)), 350);
    assert_eq!(s.token.balance(&s.merchant), 1_000);
    // No escrow: the contract itself holds nothing.
    assert_eq!(s.token.balance(&s.contract.address), 0);
    assert!(s.contract.is_settled(&id));

    // Event: topics ("settled", deal_id), data map with merchant, total, buyer_count.
    let last = events.events().last().unwrap().clone();
    let expected = Settled {
        deal_id: id.clone(),
        merchant: s.merchant.clone(),
        total: 1_000,
        buyer_count: 3,
    };
    let expected_xdr = expected.to_xdr(&s.env, &s.contract.address);
    assert_eq!(last, expected_xdr);
}

#[test]
fn recorded_auths_match_expected_args() {
    let s = setup();
    s.env.mock_all_auths();
    let b0 = Address::generate(&s.env);
    let b1 = Address::generate(&s.env);
    let b2 = Address::generate(&s.env);
    for b in [&b0, &b1, &b2] {
        s.token_admin.mint(b, &1_000);
    }
    let buyers = vec![&s.env, b0.clone(), b1.clone(), b2.clone()];
    let amounts = vec![&s.env, 100_i128, 250, 650];
    let id = deal(&s.env, 2);
    let expires = 5_000_u32;

    s.contract.settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &expires);

    let expected_for = |buyer: &Address, amount: i128| {
        (
            buyer.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((
                    s.contract.address.clone(),
                    symbol_short!("settle"),
                    auth_args(&s, &id, &buyers, &amounts, amount, expires),
                )),
                sub_invocations: std::vec![AuthorizedInvocation {
                    function: AuthorizedFunction::Contract((
                        s.token.address.clone(),
                        symbol_short!("transfer"),
                        (buyer.clone(), s.merchant.clone(), amount).into_val(&s.env),
                    )),
                    sub_invocations: std::vec![],
                }],
            },
        )
    };

    assert_eq!(
        s.env.auths(),
        std::vec![expected_for(&b0, 100), expected_for(&b1, 250), expected_for(&b2, 650)]
    );
}

#[test]
fn one_buyer_short_fails_and_no_balance_changes() {
    let s = setup();
    s.env.mock_all_auths();
    let buyers = vec![
        &s.env,
        Address::generate(&s.env),
        Address::generate(&s.env),
        Address::generate(&s.env),
    ];
    s.token_admin.mint(&buyers.get_unchecked(0), &1_000);
    s.token_admin.mint(&buyers.get_unchecked(1), &10); // short: owes 250
    s.token_admin.mint(&buyers.get_unchecked(2), &1_000);
    let amounts = vec![&s.env, 100_i128, 250, 650];
    let id = deal(&s.env, 3);
    let before = balances(&s, &buyers);

    let res = s.contract.try_settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert!(res.is_err());

    assert_eq!(balances(&s, &buyers), before);
    assert!(!s.contract.is_settled(&id));
}

#[test]
fn missing_auth_fails() {
    let s = setup();
    s.env.mock_all_auths();
    let buyers = vec![&s.env, Address::generate(&s.env), Address::generate(&s.env)];
    for b in buyers.iter() {
        s.token_admin.mint(&b, &1_000);
    }
    s.env.set_auths(&[]); // No auths at all: nobody signed.
    let amounts = vec![&s.env, 100_i128, 200];
    let id = deal(&s.env, 4);
    let before = balances(&s, &buyers);

    let res = s.contract.try_settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert!(res.is_err());
    assert_eq!(balances(&s, &buyers), before);
    assert!(!s.contract.is_settled(&id));
}

#[test]
fn one_of_three_buyers_missing_auth_fails() {
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    let s = setup();
    s.env.mock_all_auths();
    let b0 = Address::generate(&s.env);
    let b1 = Address::generate(&s.env);
    let b2 = Address::generate(&s.env); // does not sign
    for b in [&b0, &b1, &b2] {
        s.token_admin.mint(b, &1_000);
    }
    let buyers = vec![&s.env, b0.clone(), b1.clone(), b2.clone()];
    let amounts = vec![&s.env, 100_i128, 200, 300];
    let id = deal(&s.env, 5);
    let expires = 1_000_u32;
    let before = balances(&s, &buyers);

    let args_for = |amount: i128| auth_args(&s, &id, &buyers, &amounts, amount, expires);
    let transfer_args = |b: &Address, amount: i128| (b.clone(), s.merchant.clone(), amount).into_val(&s.env);
    s.env.mock_auths(&[
        MockAuth {
            address: &b0,
            invoke: &MockAuthInvoke {
                contract: &s.contract.address,
                fn_name: "settle",
                args: args_for(100),
                sub_invokes: &[MockAuthInvoke {
                    contract: &s.token.address,
                    fn_name: "transfer",
                    args: transfer_args(&b0, 100),
                    sub_invokes: &[],
                }],
            },
        },
        MockAuth {
            address: &b1,
            invoke: &MockAuthInvoke {
                contract: &s.contract.address,
                fn_name: "settle",
                args: args_for(200),
                sub_invokes: &[MockAuthInvoke {
                    contract: &s.token.address,
                    fn_name: "transfer",
                    args: transfer_args(&b1, 200),
                    sub_invokes: &[],
                }],
            },
        },
    ]);

    let res = s.contract.try_settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &expires);
    assert!(res.is_err());
    assert_eq!(balances(&s, &buyers), before);
    assert!(!s.contract.is_settled(&id));
}

#[test]
fn auth_for_different_amount_fails() {
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    let s = setup();
    s.env.mock_all_auths();
    let b0 = Address::generate(&s.env);
    let b1 = Address::generate(&s.env);
    for b in [&b0, &b1] {
        s.token_admin.mint(b, &1_000);
    }
    let buyers = vec![&s.env, b0.clone(), b1.clone()];
    let amounts = vec![&s.env, 500_i128, 200];
    let id = deal(&s.env, 6);
    let before = balances(&s, &buyers);

    // Buyer 0 signed for 100 in a [100, 200] group, but the call asks
    // for 500 from them in a [500, 200] group.
    let signed_amounts = vec![&s.env, 100_i128, 200];
    s.env.mock_auths(&[MockAuth {
        address: &b0,
        invoke: &MockAuthInvoke {
            contract: &s.contract.address,
            fn_name: "settle",
            args: auth_args(&s, &id, &buyers, &signed_amounts, 100, 1_000),
            sub_invokes: &[],
        },
    }]);
    let res = s.contract.try_settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert!(res.is_err());
    assert_eq!(balances(&s, &buyers), before);
}

#[test]
fn subset_or_changed_group_auth_fails() {
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    let s = setup();
    s.env.mock_all_auths();
    let b0 = Address::generate(&s.env);
    let b1 = Address::generate(&s.env);
    let b2 = Address::generate(&s.env);
    for b in [&b0, &b1, &b2] {
        s.token_admin.mint(b, &1_000);
    }
    let id = deal(&s.env, 18);
    let expires = 1_000_u32;
    // Both buyers signed the full group [b0, b1] paying [100, 200].
    let signed_buyers = vec![&s.env, b0.clone(), b1.clone()];
    let signed_amounts = vec![&s.env, 100_i128, 200];
    let signed_a0 = auth_args(&s, &id, &signed_buyers, &signed_amounts, 100, expires);
    let signed_inv0 = MockAuthInvoke {
        contract: &s.contract.address,
        fn_name: "settle",
        args: signed_a0,
        sub_invokes: &[],
    };
    let before = balances(&s, &signed_buyers);

    // A relayer cannot take buyer 0 alone: one buyer is rejected.
    s.env.mock_auths(&[MockAuth { address: &b0, invoke: &signed_inv0 }]);
    let solo_buyers = vec![&s.env, b0.clone()];
    let solo_amounts = vec![&s.env, 100_i128];
    let res = s.contract.try_settle(
        &id, &s.merchant, &s.token.address, &solo_buyers, &solo_amounts, &expires,
    );
    assert_eq!(res, Err(Ok(Error::InvalidBuyerCount)));

    // Nor swap buyer 1 for buyer 2, even if buyer 2 signs the new list:
    // buyer 0 only approved the original group.
    let swapped_buyers = vec![&s.env, b0.clone(), b2.clone()];
    let swapped_amounts = vec![&s.env, 100_i128, 200];
    let swapped_a2 = auth_args(&s, &id, &swapped_buyers, &swapped_amounts, 200, expires);
    let swapped_inv2 = MockAuthInvoke {
        contract: &s.contract.address,
        fn_name: "settle",
        args: swapped_a2,
        sub_invokes: &[],
    };
    s.env.mock_auths(&[
        MockAuth { address: &b0, invoke: &signed_inv0 },
        MockAuth { address: &b2, invoke: &swapped_inv2 },
    ]);
    let res = s.contract.try_settle(
        &id, &s.merchant, &s.token.address, &swapped_buyers, &swapped_amounts, &expires,
    );
    assert!(res.is_err());
    assert_eq!(balances(&s, &signed_buyers), before);
    assert_eq!(s.token.balance(&b2), 1_000);
    assert!(!s.contract.is_settled(&id));
}

#[test]
fn replaying_same_deal_id_fails() {
    let s = setup();
    s.env.mock_all_auths();
    let buyers = vec![&s.env, Address::generate(&s.env), Address::generate(&s.env)];
    for b in buyers.iter() {
        s.token_admin.mint(&b, &1_000);
    }
    let amounts = vec![&s.env, 100_i128, 200];
    let id = deal(&s.env, 7);

    s.contract.settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    let after_first = balances(&s, &buyers);

    let res = s.contract.try_settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert_eq!(res, Err(Ok(Error::AlreadySettled)));
    assert_eq!(balances(&s, &buyers), after_first);
    assert_eq!(s.token.balance(&s.merchant), 300);

    // A different deal_id still works.
    let id2 = deal(&s.env, 8);
    s.contract.settle(&id2, &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert_eq!(s.token.balance(&s.merchant), 600);
}

#[test]
fn expired_deal_fails() {
    let s = setup();
    s.env.mock_all_auths();
    s.env.ledger().with_mut(|l| l.sequence_number = 500);
    let buyers = vec![&s.env, Address::generate(&s.env), Address::generate(&s.env)];
    for b in buyers.iter() {
        s.token_admin.mint(&b, &1_000);
    }
    let amounts = vec![&s.env, 100_i128, 100];
    let id = deal(&s.env, 9);
    let before = balances(&s, &buyers);

    let res = s.contract.try_settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &499);
    assert_eq!(res, Err(Ok(Error::Expired)));
    assert_eq!(balances(&s, &buyers), before);

    // expires_ledger equal to the current ledger is still allowed.
    s.contract.settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &500);
    assert!(s.contract.is_settled(&id));
}

#[test]
fn length_mismatch_fails() {
    let s = setup();
    s.env.mock_all_auths();
    let buyers = vec![&s.env, Address::generate(&s.env), Address::generate(&s.env)];
    let amounts = vec![&s.env, 100_i128];
    let res = s.contract.try_settle(&deal(&s.env, 10), &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert_eq!(res, Err(Ok(Error::LengthMismatch)));
}

#[test]
fn duplicate_buyers_fail() {
    let s = setup();
    s.env.mock_all_auths();
    let b = Address::generate(&s.env);
    s.token_admin.mint(&b, &1_000);
    let buyers = vec![&s.env, b.clone(), Address::generate(&s.env), b.clone()];
    let amounts = vec![&s.env, 100_i128, 100, 100];
    let before = balances(&s, &buyers);
    let res = s.contract.try_settle(&deal(&s.env, 11), &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert_eq!(res, Err(Ok(Error::DuplicateBuyer)));
    assert_eq!(balances(&s, &buyers), before);
}

#[test]
fn more_than_19_buyers_fails_and_19_works() {
    let s = setup();
    s.env.mock_all_auths();
    let mut buyers: Vec<Address> = Vec::new(&s.env);
    let mut amounts: Vec<i128> = Vec::new(&s.env);
    for _ in 0..20 {
        let b = Address::generate(&s.env);
        s.token_admin.mint(&b, &1_000);
        buyers.push_back(b);
        amounts.push_back(10);
    }
    let res = s.contract.try_settle(&deal(&s.env, 12), &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert_eq!(res, Err(Ok(Error::InvalidBuyerCount)));
    assert_eq!(s.token.balance(&s.merchant), 0);

    let buyers19 = buyers.slice(0..19);
    let amounts19 = amounts.slice(0..19);
    let total = s.contract.settle(&deal(&s.env, 13), &s.merchant, &s.token.address, &buyers19, &amounts19, &1_000);
    assert_eq!(total, 190);
    assert_eq!(s.token.balance(&s.merchant), 190);
}

#[test]
fn zero_buyers_fails() {
    let s = setup();
    s.env.mock_all_auths();
    let buyers: Vec<Address> = Vec::new(&s.env);
    let amounts: Vec<i128> = Vec::new(&s.env);
    let res = s.contract.try_settle(&deal(&s.env, 14), &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert_eq!(res, Err(Ok(Error::InvalidBuyerCount)));
}

#[test]
fn zero_and_negative_amounts_fail() {
    let s = setup();
    s.env.mock_all_auths();
    let buyers = vec![&s.env, Address::generate(&s.env), Address::generate(&s.env)];
    for b in buyers.iter() {
        s.token_admin.mint(&b, &1_000);
    }
    let before = balances(&s, &buyers);
    let zero = vec![&s.env, 100_i128, 0];
    let res = s.contract.try_settle(&deal(&s.env, 15), &s.merchant, &s.token.address, &buyers, &zero, &1_000);
    assert_eq!(res, Err(Ok(Error::NonPositiveAmount)));

    let negative = vec![&s.env, 100_i128, -5];
    let res = s.contract.try_settle(&deal(&s.env, 16), &s.merchant, &s.token.address, &buyers, &negative, &1_000);
    assert_eq!(res, Err(Ok(Error::NonPositiveAmount)));
    assert_eq!(balances(&s, &buyers), before);
}

#[test]
fn single_buyer_fails() {
    let s = setup();
    s.env.mock_all_auths();
    let buyers = vec![&s.env, Address::generate(&s.env)];
    s.token_admin.mint(&buyers.get_unchecked(0), &1_000);
    let amounts = vec![&s.env, 42_i128];
    let id = deal(&s.env, 17);
    // Group checkout means at least 2 buyers. One buyer alone must
    // never settle, so a relayer cannot take a single share.
    let res = s.contract.try_settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert_eq!(res, Err(Ok(Error::InvalidBuyerCount)));
    assert_eq!(s.token.balance(&s.merchant), 0);
}

#[test]
fn subset_call_with_full_group_signatures_fails_and_deal_survives() {
    use soroban_sdk::testutils::{MockAuth, MockAuthInvoke};
    let s = setup();
    s.env.mock_all_auths();
    let b0 = Address::generate(&s.env);
    let b1 = Address::generate(&s.env);
    let b2 = Address::generate(&s.env);
    for b in [&b0, &b1, &b2] {
        s.token_admin.mint(b, &1_000);
    }
    let buyers = vec![&s.env, b0.clone(), b1.clone(), b2.clone()];
    let amounts = vec![&s.env, 100_i128, 200, 300];
    let id = deal(&s.env, 18);
    let expires = 1_000_u32;
    let before = balances(&s, &buyers);

    // All three sign for the FULL group (hash of 3 pairs, count 3, total 600).
    let a0 = auth_args(&s, &id, &buyers, &amounts, 100, expires);
    let a1 = auth_args(&s, &id, &buyers, &amounts, 200, expires);
    let a2 = auth_args(&s, &id, &buyers, &amounts, 300, expires);
    let t0 = (b0.clone(), s.merchant.clone(), 100_i128).into_val(&s.env);
    let t1 = (b1.clone(), s.merchant.clone(), 200_i128).into_val(&s.env);
    let t2 = (b2.clone(), s.merchant.clone(), 300_i128).into_val(&s.env);
    let sub0 = [MockAuthInvoke { contract: &s.token.address, fn_name: "transfer", args: t0, sub_invokes: &[] }];
    let sub1 = [MockAuthInvoke { contract: &s.token.address, fn_name: "transfer", args: t1, sub_invokes: &[] }];
    let sub2 = [MockAuthInvoke { contract: &s.token.address, fn_name: "transfer", args: t2, sub_invokes: &[] }];
    let inv0 = MockAuthInvoke { contract: &s.contract.address, fn_name: "settle", args: a0, sub_invokes: &sub0 };
    let inv1 = MockAuthInvoke { contract: &s.contract.address, fn_name: "settle", args: a1, sub_invokes: &sub1 };
    let inv2 = MockAuthInvoke { contract: &s.contract.address, fn_name: "settle", args: a2, sub_invokes: &sub2 };
    s.env.mock_auths(&[
        MockAuth { address: &b0, invoke: &inv0 },
        MockAuth { address: &b1, invoke: &inv1 },
        MockAuth { address: &b2, invoke: &inv2 },
    ]);

    // Attack: settle only b0+b1 with their full-group signatures. The
    // subset call computes a different group hash, count 2, total 300,
    // so require_auth must refuse. No balance moves,
    // deal_id not burned.
    let subset_buyers = vec![&s.env, b0.clone(), b1.clone()];
    let subset_amounts = vec![&s.env, 100_i128, 200];
    let res = s.contract.try_settle(
        &id, &s.merchant, &s.token.address, &subset_buyers, &subset_amounts, &expires);
    assert!(res.is_err());
    assert_eq!(balances(&s, &buyers), before);
    assert!(!s.contract.is_settled(&id));

    // Single-buyer subset is refused the same way.
    let one_buyer = vec![&s.env, b0.clone()];
    let one_amount = vec![&s.env, 100_i128];
    let res = s.contract.try_settle(
        &id, &s.merchant, &s.token.address, &one_buyer, &one_amount, &expires);
    assert!(res.is_err());
    assert_eq!(balances(&s, &buyers), before);
    assert!(!s.contract.is_settled(&id));

    // The real full-group call still settles with the same signatures.
    let total = s.contract.settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &expires);
    assert_eq!(total, 600);
    assert_eq!(s.token.balance(&s.merchant), 600);
    assert!(s.contract.is_settled(&id));
}


#[test]
fn group_hash_binds_every_buyer_and_amount() {
    let s = setup();
    let b0 = Address::generate(&s.env);
    let b1 = Address::generate(&s.env);
    let buyers = vec![&s.env, b0.clone(), b1.clone()];
    let amounts = vec![&s.env, 100_i128, 200];
    let h = s.contract.group_hash(&buyers, &amounts);
    assert_eq!(h, s.contract.group_hash(&buyers, &amounts));
    assert_ne!(h, s.contract.group_hash(
        &vec![&s.env, b0.clone()], &vec![&s.env, 100_i128]));
    assert_ne!(h, s.contract.group_hash(
        &buyers, &vec![&s.env, 100_i128, 201]));
    assert_ne!(h, s.contract.group_hash(
        &vec![&s.env, b1.clone(), b0.clone()],
        &vec![&s.env, 200_i128, 100]));
}
