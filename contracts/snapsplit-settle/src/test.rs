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
                    (
                        id.clone(),
                        s.merchant.clone(),
                        s.token.address.clone(),
                        amount,
                        expires,
                    )
                        .into_val(&s.env),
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

    let args_for = |amount: i128| {
        (id.clone(), s.merchant.clone(), s.token.address.clone(), amount, expires).into_val(&s.env)
    };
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
    s.token_admin.mint(&b0, &1_000);
    let buyers = vec![&s.env, b0.clone()];
    let amounts = vec![&s.env, 500_i128];
    let id = deal(&s.env, 6);
    let before = balances(&s, &buyers);

    // Buyer signed for 100, but the call asks for 500.
    s.env.mock_auths(&[MockAuth {
        address: &b0,
        invoke: &MockAuthInvoke {
            contract: &s.contract.address,
            fn_name: "settle",
            args: (id.clone(), s.merchant.clone(), s.token.address.clone(), 100_i128, 1_000_u32)
                .into_val(&s.env),
            sub_invokes: &[],
        },
    }]);
    let res = s.contract.try_settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &1_000);
    assert!(res.is_err());
    assert_eq!(balances(&s, &buyers), before);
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
    let buyers = vec![&s.env, Address::generate(&s.env)];
    s.token_admin.mint(&buyers.get_unchecked(0), &1_000);
    let amounts = vec![&s.env, 100_i128];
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
fn single_buyer_works() {
    let s = setup();
    s.env.mock_all_auths();
    let buyers = vec![&s.env, Address::generate(&s.env)];
    s.token_admin.mint(&buyers.get_unchecked(0), &1_000);
    let amounts = vec![&s.env, 42_i128];
    let id = deal(&s.env, 17);
    assert_eq!(s.contract.settle(&id, &s.merchant, &s.token.address, &buyers, &amounts, &1_000), 42);
    assert_eq!(s.token.balance(&s.merchant), 42);
}
