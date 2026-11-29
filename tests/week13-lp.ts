import * as anchor from "@anchor-lang/core";
import { Program } from "@anchor-lang/core";
import { assert } from "chai";
import {
  getAccount,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import { Vault } from "../target/types/vault";
import {
  CLMM,
  loadDevnetState,
  loadSdk,
  MEMO,
  positionAddresses,
  quoteSwap,
  raydiumAvailable,
  readPool,
  traderSwap,
} from "./helpers/raydium";
import type { DevnetState } from "./helpers/raydium";

describe("Неделя 13 — позиция vault в CLMM-пуле Raydium", function () {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.vault as Program<Vault>;
  const conn = provider.connection;
  const { PublicKey, Keypair, ComputeBudgetProgram, SystemProgram, SYSVAR_RENT_PUBKEY, LAMPORTS_PER_SOL } = anchor.web3;
  const BN = anchor.BN;
  type PK = anchor.web3.PublicKey;

  // ждём статус "confirmed": SDK Raydium читает пул на этом уровне, иначе видит состояние «до» транзакции
  const C: anchor.web3.ConfirmOptions = { commitment: "confirmed", preflightCommitment: "confirmed" };
  const admin = provider.wallet.publicKey;
  const payer = (provider.wallet as any).payer as anchor.web3.Keypair;
  const D = 10 ** 6;
  const units = (n: number) => new BN(n * D);
  const fmt = (b: anchor.BN) => (b.toNumber() / D).toFixed(6);
  const pda = (seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const ata = (mint: PK, owner: PK) => getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
  const raw = async (a: PK) => new BN((await getAccount(conn, a, "confirmed")).amount.toString());

  let s: DevnetState;
  let sdk: Awaited<ReturnType<typeof loadSdk>>; // только чтение
  let trader: Awaited<ReturnType<typeof loadSdk>>; // SDK с кошельком — «внешний трейдер»
  let tILYA: PK;
  let vaultPda: PK;
  let shareMint: PK;
  let vaultAuthority: PK;
  // токены пула в порядке Raydium (mint0 < mint1)
  let mint0: PK, mint1: PK, poolVault0: PK, poolVault1: PK, vaultAcc0: PK, vaultAcc1: PK;
  let spacing: number;
  // текущая позиция vault
  let nft: anchor.web3.Keypair;
  let range: { lower: number; upper: number };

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

  const tickNow = async () => (await readPool(sdk, s.pool.id)).computePoolInfo.tickCurrent as number;
  const cu = (units: number) => [ComputeBudgetProgram.setComputeUnitLimit({ units })];

  /** Узкий диапазон вокруг текущей цены: 3 шага вниз и 4 вверх */
  const rangeAroundPrice = async () => {
    const t = await tickNow();
    const base = Math.floor(t / spacing) * spacing;
    return { lower: base - 3 * spacing, upper: base + 4 * spacing };
  };

  const openLp = (r: { lower: number; upper: number }, amount0Max: anchor.BN, amount1Max: anchor.BN, nftMint: anchor.web3.Keypair) => {
    const p = positionAddresses(s.pool.id, nftMint.publicKey, r.lower, r.upper, spacing);
    return program.methods
      .openLpPosition(r.lower, r.upper, p.tickArrayLowerStart, p.tickArrayUpperStart, new BN(0), amount0Max, amount1Max, true)
      .accountsPartial({
        admin,
        vault: vaultPda,
        vaultAuthority,
        lpPosition: pda([Buffer.from("lp"), vaultPda.toBuffer(), nftMint.publicKey.toBuffer()]),
        positionNftMint: nftMint.publicKey,
        positionNftAccount: getAssociatedTokenAddressSync(nftMint.publicKey, vaultAuthority, true, TOKEN_2022_PROGRAM_ID),
        clmmProgram: CLMM,
        poolState: new PublicKey(s.pool.id),
        protocolPosition: p.protocolPosition,
        tickArrayLower: p.tickArrayLower,
        tickArrayUpper: p.tickArrayUpper,
        personalPosition: p.personalPosition,
        tokenAccount0: vaultAcc0,
        tokenAccount1: vaultAcc1,
        tokenVault0: poolVault0,
        tokenVault1: poolVault1,
        vault0Mint: mint0,
        vault1Mint: mint1,
        rent: SYSVAR_RENT_PUBKEY,
        tokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram2022: TOKEN_2022_PROGRAM_ID,
      })
      .preInstructions(cu(800_000))
      .signers([nftMint]);
  };

  const manageAccounts = (signerAdmin: PK = admin) => {
    const p = positionAddresses(s.pool.id, nft.publicKey, range.lower, range.upper, spacing);
    return {
      admin: signerAdmin,
      vault: vaultPda,
      vaultAuthority,
      lpPosition: pda([Buffer.from("lp"), vaultPda.toBuffer(), nft.publicKey.toBuffer()]),
      positionNftMint: nft.publicKey,
      positionNftAccount: getAssociatedTokenAddressSync(nft.publicKey, vaultAuthority, true, TOKEN_2022_PROGRAM_ID),
      personalPosition: p.personalPosition,
      clmmProgram: CLMM,
      poolState: new PublicKey(s.pool.id),
      protocolPosition: p.protocolPosition,
      tokenVault0: poolVault0,
      tokenVault1: poolVault1,
      tickArrayLower: p.tickArrayLower,
      tickArrayUpper: p.tickArrayUpper,
      recipientTokenAccount0: vaultAcc0,
      recipientTokenAccount1: vaultAcc1,
      vault0Mint: mint0,
      vault1Mint: mint1,
      tokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram2022: TOKEN_2022_PROGRAM_ID,
      memoProgram: MEMO,
    };
  };

  /** swap_via_raydium из недели 12 — чтобы у vault были оба токена пула */
  const vaultSwap = async (inputMint: PK, outputMint: PK, amountIn: anchor.BN) => {
    const q = await quoteSwap(sdk, s.pool.id, inputMint.toBase58(), amountIn, 1);
    await program.methods
      .swapViaRaydium(amountIn, q.minOut)
      .accountsPartial({
        admin,
        vault: vaultPda,
        vaultAuthority,
        inputTokenAccount: ata(inputMint, vaultAuthority),
        outputTokenAccount: ata(outputMint, vaultAuthority),
        clmmProgram: CLMM,
        ...q.accounts,
        tokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram2022: TOKEN_2022_PROGRAM_ID,
        memoProgram: MEMO,
      })
      .remainingAccounts(q.remaining)
      .preInstructions(cu(600_000))
      .rpc(C);
  };

  before(async function () {
    const st = loadDevnetState();
    if (!(await raydiumAvailable(conn, st))) {
      console.log("    ⏭  Raydium не найден в этой сети — запусти валидатор с клоном devnet:");
      console.log("       solana-test-validator --reset $(npx tsx scripts/localnet.ts)");
      this.skip();
    }
    s = st!;
    sdk = await loadSdk(conn);
    trader = await loadSdk(conn, payer);
    tILYA = new PublicKey(s.tokenA.mint);
    const tUSD = new PublicKey(s.tokenB.mint);
    spacing = s.ammConfig.tickSpacing;

    const { poolInfo, poolKeys } = await readPool(sdk, s.pool.id);
    mint0 = new PublicKey(poolInfo.mintA.address);
    mint1 = new PublicKey(poolInfo.mintB.address);
    poolVault0 = new PublicKey(poolKeys.vault.A);
    poolVault1 = new PublicKey(poolKeys.vault.B);

    vaultPda = pda([Buffer.from("vault"), tILYA.toBuffer()]);
    shareMint = pda([Buffer.from("shares"), vaultPda.toBuffer()]);
    vaultAuthority = pda([Buffer.from("authority"), vaultPda.toBuffer()]);
    vaultAcc0 = ata(mint0, vaultAuthority);
    vaultAcc1 = ata(mint1, vaultAuthority);

    // токены: себе (как вкладчику и «трейдеру»)
    const mine = await getOrCreateAssociatedTokenAccount(conn, payer, tILYA, admin);
    await mintTo(conn, payer, tILYA, mine.address, payer, 20_000 * D);
    await mintTo(conn, payer, tUSD, (await getOrCreateAssociatedTokenAccount(conn, payer, tUSD, admin)).address, payer, 20_000 * D);

    if (!(await conn.getAccountInfo(vaultPda))) {
      await program.methods
        .initializeVault(units(1_000_000))
        .accountsPartial({ admin, assetMint: tILYA, vault: vaultPda, vaultAuthority, shareMint, vaultTokenAccount: ata(tILYA, vaultAuthority), tokenProgram: TOKEN_PROGRAM_ID })
        .rpc(C);
    }
    await getOrCreateAssociatedTokenAccount(conn, payer, tUSD, vaultAuthority, true);

    await program.methods
      .deposit(units(3000))
      .accountsPartial({
        owner: admin,
        vault: vaultPda,
        vaultAuthority,
        assetMint: tILYA,
        shareMint,
        vaultTokenAccount: ata(tILYA, vaultAuthority),
        userAssetAccount: mine.address,
        userShareAccount: ata(shareMint, admin),
        position: pda([Buffer.from("position"), vaultPda.toBuffer(), admin.toBuffer()]),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc(C);

    // половину — в tUSD через Raydium (неделя 12), чтобы было из чего давать ликвидность
    await vaultSwap(tILYA, tUSD, units(1500));

    // vault_authority платит аренду за позицию Raydium (NFT, PersonalPosition, tick arrays)
    await provider.sendAndConfirm(
      new anchor.web3.Transaction().add(
        SystemProgram.transfer({ fromPubkey: admin, toPubkey: vaultAuthority, lamports: 1 * LAMPORTS_PER_SOL }),
      ),
      [],
      C,
    );
  });

  it("open_lp_position: позиция в узком диапазоне вокруг цены, NFT у vault", async () => {
    range = await rangeAroundPrice();
    nft = Keypair.generate();
    const [b0, b1] = [await raw(vaultAcc0), await raw(vaultAcc1)];
    await openLp(range, units(300), await raw(vaultAcc1), nft).rpc(C);

    const lp = await program.account.lpPosition.fetch(pda([Buffer.from("lp"), vaultPda.toBuffer(), nft.publicKey.toBuffer()]));
    assert.equal(lp.tickLower, range.lower);
    assert.equal(lp.tickUpper, range.upper);
    const nftAcc = await getAccount(conn, getAssociatedTokenAddressSync(nft.publicKey, vaultAuthority, true, TOKEN_2022_PROGRAM_ID), "confirmed", TOKEN_2022_PROGRAM_ID);
    assert.equal(Number(nftAcc.amount), 1, "NFT позиции лежит у vault_authority");
    const [a0, a1] = [await raw(vaultAcc0), await raw(vaultAcc1)];
    console.log(`      тик ${await tickNow()}, диапазон [${range.lower}, ${range.upper}), внесено ${fmt(b0.sub(a0))} + ${fmt(b1.sub(a1))}`);
    assert.ok(b0.sub(a0).gtn(0) && b1.sub(a1).gtn(0), "в диапазоне позиция берёт оба токена");
  });

  it("чужой не может управлять позицией → Unauthorized", async () => {
    const stranger = Keypair.generate();
    await expectError(
      program.methods.collectLpFees().accountsPartial(manageAccounts(stranger.publicKey)).signers([stranger]).rpc(C),
      /Unauthorized/,
    );
  });

  it("пока цена в диапазоне — ребалансировка запрещена (PositionInRange)", async () => {
    await expectError(
      program.methods.closeLpPosition(new BN(0), new BN(0), true).accountsPartial(manageAccounts()).preInstructions(cu(600_000)).rpc(C),
      /PositionInRange/,
    );
  });

  it("трейдер продаёт 1500 токенов через пул → цена выходит из диапазона", async () => {
    const before = await tickNow();
    await traderSwap(trader, s.pool.id, mint0.toBase58(), units(1500));
    const after = await tickNow();
    console.log(`      тик ${before} → ${after} (диапазон [${range.lower}, ${range.upper}))`);
    assert.ok(after < range.lower, "цена ушла ниже диапазона");
  });

  it("collect_lp_fees: позиция заработала комиссию на сделке трейдера", async () => {
    const [b0, b1] = [await raw(vaultAcc0), await raw(vaultAcc1)];
    await program.methods.collectLpFees().accountsPartial(manageAccounts()).preInstructions(cu(600_000)).rpc(C);
    const [f0, f1] = [(await raw(vaultAcc0)).sub(b0), (await raw(vaultAcc1)).sub(b1)];
    console.log(`      комиссии: ${fmt(f0)} (token0) + ${fmt(f1)} (token1)`);
    assert.ok(f0.add(f1).gtn(0), "комиссия > 0");
  });

  it("ребалансировка: закрыть вышедшую позицию и открыть новую вокруг текущей цены", async () => {
    const [b0, b1] = [await raw(vaultAcc0), await raw(vaultAcc1)];
    const old = manageAccounts();
    await program.methods.closeLpPosition(new BN(0), new BN(0), true).accountsPartial(old).preInstructions(cu(800_000)).rpc(C);
    assert.isNull(await conn.getAccountInfo(old.lpPosition), "запись о позиции удалена");
    assert.isNull(await conn.getAccountInfo(old.personalPosition), "позиция Raydium закрыта");
    console.log(`      из старой позиции вернулось ${fmt((await raw(vaultAcc0)).sub(b0))} + ${fmt((await raw(vaultAcc1)).sub(b1))}`);

    range = await rangeAroundPrice();
    nft = Keypair.generate();
    await openLp(range, units(300), await raw(vaultAcc1), nft).rpc(C);
    const t = await tickNow();
    console.log(`      новая позиция [${range.lower}, ${range.upper}), тик ${t}`);
    assert.ok(t >= range.lower && t < range.upper, "новая позиция в диапазоне");
  });

  it("close_lp_position: вся ликвидность возвращается в vault", async () => {
    const [b0, b1] = [await raw(vaultAcc0), await raw(vaultAcc1)];
    const acc = manageAccounts();
    await program.methods.closeLpPosition(new BN(0), new BN(0), false).accountsPartial(acc).preInstructions(cu(800_000)).rpc(C);
    assert.isNull(await conn.getAccountInfo(acc.lpPosition));
    const [g0, g1] = [(await raw(vaultAcc0)).sub(b0), (await raw(vaultAcc1)).sub(b1)];
    console.log(`      вернулось ${fmt(g0)} + ${fmt(g1)}`);
    assert.ok(g0.add(g1).gtn(0));
  });
});
