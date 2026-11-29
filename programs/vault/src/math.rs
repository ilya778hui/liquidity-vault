//! Математика долей (как в стандарте ERC-4626).
//!
//! shares = amount * (total_shares + V_S) / (total_assets + V_A)   — при депозите
//! assets = shares * (total_assets + V_A) / (total_shares + V_S)   — при выводе
//! Округление всегда вниз — в пользу vault, чтобы нельзя было «вытащить» лишнее.

use crate::constants::{VIRTUAL_ASSETS, VIRTUAL_SHARES};
use crate::errors::VaultError;
use anchor_lang::prelude::*;

pub fn shares_for_deposit(amount: u64, total_assets: u64, total_shares: u64) -> Result<u64> {
    let num = (amount as u128)
        .checked_mul(total_shares as u128 + VIRTUAL_SHARES)
        .ok_or(VaultError::MathOverflow)?;
    let shares = num / (total_assets as u128 + VIRTUAL_ASSETS);
    u64::try_from(shares).map_err(|_| error!(VaultError::MathOverflow))
}

pub fn assets_for_shares(shares: u64, total_assets: u64, total_shares: u64) -> Result<u64> {
    let num = (shares as u128)
        .checked_mul(total_assets as u128 + VIRTUAL_ASSETS)
        .ok_or(VaultError::MathOverflow)?;
    let assets = num / (total_shares as u128 + VIRTUAL_SHARES);
    u64::try_from(assets).map_err(|_| error!(VaultError::MathOverflow))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_deposit_is_one_to_one() {
        assert_eq!(shares_for_deposit(1_000_000, 0, 0).unwrap(), 1_000_000);
    }

    #[test]
    fn proportional_after_profit() {
        // в vault 1000 активов на 1000 shares, прибыль +100 → 1100 активов
        let shares = shares_for_deposit(1_100, 1_100, 1_000).unwrap();
        assert_eq!(shares, 1_000); // за 1100 токенов получаем ~1000 shares (цена доли выросла)
    }

    #[test]
    fn withdraw_returns_proportional_assets() {
        assert_eq!(assets_for_shares(500, 1_000, 1_000).unwrap(), 500);
        assert_eq!(assets_for_shares(500, 1_100, 1_000).unwrap(), 549); // 550 с округлением вниз
    }

    #[test]
    fn round_trip_never_gains() {
        let (ta, ts) = (123_456_789u64, 98_765_432u64);
        for amount in [1u64, 7, 1_000, 999_999, 50_000_000] {
            let s = shares_for_deposit(amount, ta, ts).unwrap();
            let back = assets_for_shares(s, ta + amount, ts + s).unwrap();
            assert!(back <= amount, "amount={amount} back={back}");
        }
    }

    #[test]
    fn inflation_attack_is_mitigated() {
        // атакующий: 1 share на 1 токен, потом «дарит» vault 1_000_000 токенов
        let (ta, ts) = (1_000_001u64, 1u64);
        // жертва вносит 2_000_000 — должна получить хоть сколько-то shares
        assert!(shares_for_deposit(2_000_000, ta, ts).unwrap() > 0);
    }
}
