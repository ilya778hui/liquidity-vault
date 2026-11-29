import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { assert } from "chai";
import {
  createMint, mintTo, getMint, getAccount, getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount, TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Vault } from "../target/types/vault";

describe("Liquidity Vault — недели 8–10", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.vault as Program<Vault>;
  const conn = provider.connection;
  const { PublicKey, Keypair, LAMPORTS_PER_SOL } = anchor.web3;
  const BN = anchor.BN;

  const admin = provider.wallet.publicKey;
  const payer = (provider.wallet as any).payer as anchor.web3.Keypair;
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  const D = 10 ** 6; // 6 знаков после запятой
  const units = (n: number) => new BN(n * D);

  let assetMint: anchor.web3.PublicKey;
  let vaultPda: anchor.web3.PublicKey;
  let shareMint: anchor.web3.PublicKey;
  let vaultAuthority: anchor.web3.PublicKey;
  let vaultAta: anchor.web3.PublicKey;

  const pda = (seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const positionPda = (owner: anchor.web3.PublicKey) =>
    pda([Buffer.from("position"), vaultPda.toBuffer(), owner.toBuffer()]);
  const ata = (mint: anchor.web3.PublicKey, owner: anchor.web3.PublicKey) =>
    getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
  const bal = async (a: anchor.web3.PublicKey) => Number((await getAccount(conn, a)).amount) / D;

  const expectError = async (p: Promise<unknown>, expected: RegExp) => {
    let err: any = null;
    try {
      await p;
    } catch (e: any) {
      err = e;
    }
    assert.isNotNull(err, `ожидалась ошибка ${expected}`);
    assert.match(String(err) + JSON.stringify(err?.logs ?? []), expected);
  };

  const airdrop = async (to: anchor.web3.PublicKey) => {
    const sig = await conn.requestAirdrop(to, 2 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
  };

  const depositIx = (user: anchor.web3.Keypair, amount: anchor.BN) =>
    program.methods
      .deposit(amount)
      .accountsPartial({
        owner: user.publicKey,
        vault: vaultPda,
        vaultAuthority,
        assetMint,
        shareMint,
        vaultTokenAccount: vaultAta,
        userAssetAccount: ata(assetMint, user.publicKey),
        userShareAccount: ata(shareMint, user.publicKey),
        position: positionPda(user.publicKey),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([user]);

  const withdrawIx = (user: anchor.web3.Keypair, shares: anchor.BN, positionOf = user.publicKey) =>
    program.methods
      .withdraw(shares)
      .accountsPartial({
        owner: user.publicKey,
        vault: vaultPda,
        vaultAuthority,
        assetMint,
        shareMint,
        vaultTokenAccount: vaultAta,
        userAssetAccount: ata(assetMint, user.publicKey),
        userShareAccount: ata(shareMint, user.publicKey),
        position: positionPda(positionOf),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .signers([user]);

  before(async () => {
    await airdrop(alice.publicKey);
    await airdrop(bob.publicKey);
    // тестовый asset-токен (как будто USDC) и по 1000 токенов Алисе и Бобу
    assetMint = await createMint(conn, payer, admin, null, 6);
    for (const u of [alice, bob]) {
      const a = await getOrCreateAssociatedTokenAccount(conn, payer, assetMint, u.publicKey);
      await mintTo(conn, payer, assetMint, a.address, payer, 1_000 * D);
    }
    vaultPda = pda([Buffer.from("vault"), assetMint.toBuffer()]);
    shareMint = pda([Buffer.from("shares"), vaultPda.toBuffer()]);
    vaultAuthority = pda([Buffer.from("authority"), vaultPda.toBuffer()]);
    vaultAta = ata(assetMint, vaultAuthority);
  });

  // ---------------------------------------------------------------- неделя 8
  it("initialize_vault: настройки, share-mint и хранилище", async () => {
    await program.methods
      .initializeVault(units(1_000_000))
      .accountsPartial({ admin, assetMint, vault: vaultPda, vaultAuthority, shareMint, vaultTokenAccount: vaultAta, tokenProgram: TOKEN_PROGRAM_ID })
      .rpc();
    const v = await program.account.vaultConfig.fetch(vaultPda);
    assert.ok(v.shareMint.equals(shareMint));
    const sm = await getMint(conn, shareMint);
    assert.ok(sm.mintAuthority!.equals(vaultAuthority), "share-токен выпускает только vault authority (PDA)");
    assert.ok((await getAccount(conn, vaultAta)).owner.equals(vaultAuthority), "хранилищем владеет PDA");
  });

  // ---------------------------------------------------------------- неделя 9
  it("deposit: первый депозит 1:1 — Алиса вносит 100, получает 100 shares", async () => {
    await depositIx(alice, units(100)).rpc();
    assert.equal(await bal(ata(shareMint, alice.publicKey)), 100);
    assert.equal(await bal(ata(assetMint, alice.publicKey)), 900);
    assert.equal(await bal(vaultAta), 100);
    const v = await program.account.vaultConfig.fetch(vaultPda);
    assert.equal(v.totalAssets.toNumber(), 100 * D);
    assert.equal(v.totalShares.toNumber(), 100 * D);
    const p = await program.account.userPosition.fetch(positionPda(alice.publicKey));
    assert.equal(p.shares.toNumber(), 100 * D);
    assert.equal(p.deposited.toNumber(), 100 * D);
  });

  it("deposit: Боб вносит 50 — получает 50 shares, PDA создаётся автоматически", async () => {
    await depositIx(bob, units(50)).rpc();
    assert.equal(await bal(ata(shareMint, bob.publicKey)), 50);
    assert.equal(await bal(vaultAta), 150);
    assert.equal(Number((await getMint(conn, shareMint)).supply) / D, 150);
  });

  it("deposit 0 → ZeroAmount", async () => {
    await expectError(depositIx(alice, new BN(0)).rpc(), /ZeroAmount/);
  });

  it("deposit сверх лимита → DepositCapExceeded", async () => {
    await program.methods.setDepositCap(units(200)).accountsPartial({ admin, vault: vaultPda }).rpc();
    await expectError(depositIx(alice, units(60)).rpc(), /DepositCapExceeded/); // 150 + 60 > 200
    await program.methods.setDepositCap(units(1_000_000)).accountsPartial({ admin, vault: vaultPda }).rpc();
  });

  it("на паузе депозит запрещён (VaultPaused)", async () => {
    await program.methods.setPaused(true).accountsPartial({ admin, vault: vaultPda }).rpc();
    await expectError(depositIx(alice, units(1)).rpc(), /VaultPaused/);
  });

  // ---------------------------------------------------------------- неделя 10
  it("withdraw работает даже на паузе: Алиса сжигает 40 shares → получает 40 токенов", async () => {
    await withdrawIx(alice, units(40)).rpc();
    await program.methods.setPaused(false).accountsPartial({ admin, vault: vaultPda }).rpc();
    assert.equal(await bal(ata(shareMint, alice.publicKey)), 60);
    assert.equal(await bal(ata(assetMint, alice.publicKey)), 940);
    assert.equal(await bal(vaultAta), 110);
    assert.equal(Number((await getMint(conn, shareMint)).supply) / D, 110, "shares сожжены");
  });

  it("нельзя вывести больше своих shares → InsufficientShares", async () => {
    await expectError(withdrawIx(bob, units(51)).rpc(), /InsufficientShares/);
  });

  it("нельзя выводить из чужой позиции", async () => {
    await expectError(withdrawIx(bob, units(1), alice.publicKey).rpc(), /ConstraintSeeds|Unauthorized/);
  });

  it("полный вывод + close_position: всё вернулось, rent возвращён", async () => {
    await withdrawIx(alice, units(60)).rpc();
    await withdrawIx(bob, units(50)).rpc();
    assert.equal(await bal(ata(assetMint, alice.publicKey)), 1_000);
    assert.equal(await bal(ata(assetMint, bob.publicKey)), 1_000);
    assert.equal(await bal(vaultAta), 0);
    const v = await program.account.vaultConfig.fetch(vaultPda);
    assert.equal(v.totalShares.toNumber(), 0);

    await program.methods
      .closePosition()
      .accountsPartial({ owner: alice.publicKey, vault: vaultPda, position: positionPda(alice.publicKey) })
      .signers([alice])
      .rpc();
    assert.isNull(await conn.getAccountInfo(positionPda(alice.publicKey)));
  });
});
