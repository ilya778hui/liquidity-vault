//! Неделя 12–13 — ручной CPI в Raydium CLMM.
//!
//! Вместо подключения целого крейта Raydium (он тянет metaplex и свою версию Anchor)
//! собираем инструкции сами: 8 байт дискриминатора Anchor (`sha256("global:<имя>")[..8]`)
//! + аргументы в Borsh + список аккаунтов в том же порядке, что в контексте Raydium.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
};

/// Raydium CLMM в devnet (в mainnet — CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK).
pub const CLMM_PROGRAM_ID: Pubkey = pubkey!("DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH");
pub const MEMO_PROGRAM_ID: Pubkey = pubkey!("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

pub mod ix {
    pub const SWAP_V2: [u8; 8] = [43, 4, 237, 11, 26, 201, 30, 98];
    pub const OPEN_POSITION_WITH_TOKEN22_NFT: [u8; 8] = [77, 255, 174, 82, 125, 29, 201, 46];
    pub const INCREASE_LIQUIDITY_V2: [u8; 8] = [133, 29, 89, 223, 69, 238, 176, 10];
    pub const DECREASE_LIQUIDITY_V2: [u8; 8] = [58, 127, 188, 62, 79, 82, 196, 96];
    pub const CLOSE_POSITION: [u8; 8] = [123, 134, 81, 0, 49, 68, 98, 98];
}

/// Удобная запись аккаунта: (AccountInfo, writable, signer)
pub type Acc<'a, 'info> = (&'a AccountInfo<'info>, bool, bool);

/// Собрать инструкцию и вызвать Raydium с подписью PDA vault_authority.
pub fn invoke_raydium<'info>(
    clmm_program: &AccountInfo<'info>,
    data: Vec<u8>,
    accounts: &[Acc<'_, 'info>],
    remaining: &[AccountInfo<'info>],
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    let mut metas: Vec<AccountMeta> = accounts
        .iter()
        .map(|(a, w, s)| if *w { AccountMeta::new(*a.key, *s) } else { AccountMeta::new_readonly(*a.key, *s) })
        .collect();
    // remaining accounts (tick arrays, bitmap extension) — всегда writable, не подписанты
    metas.extend(remaining.iter().map(|a| AccountMeta::new(*a.key, false)));

    let mut infos: Vec<AccountInfo<'info>> = accounts.iter().map(|(a, _, _)| (*a).clone()).collect();
    infos.extend(remaining.iter().cloned());
    infos.push(clmm_program.clone());

    let ix = Instruction { program_id: *clmm_program.key, accounts: metas, data };
    invoke_signed(&ix, &infos, signer_seeds)?;
    Ok(())
}

/// Данные инструкции: дискриминатор + Borsh-аргументы.
pub fn ix_data<T: AnchorSerialize>(disc: [u8; 8], args: T) -> Result<Vec<u8>> {
    let mut data = disc.to_vec();
    args.serialize(&mut data)?;
    Ok(data)
}
