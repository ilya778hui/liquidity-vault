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
import { CLMM, loadDevnetState, loadSdk, MEMO, quoteSwap, raydiumAvailable } from "./helpers/raydium";
import type { DevnetState } from "./helpers/raydium";

describe("Неделя 12 — swap из vault через Raydium CLMM (slippage)", function () {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.vault as Program<Vault>;
  const conn = provider.connection;
  const { PublicKey, Keypair, ComputeBudgetProgram } = anchor.web3;
  const BN = anchor.BN;

  const admin = provider.wallet.publicKey;
  const payer = (provider.wallet as any).payer as anchor.web3.Keypair;
  const D = 10 ** 6;
  const units = (n: number) => new BN(n * D);
  const pda = (seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const ata = (mint: anchor.web3.PublicKey, owner: anchor.web3.PublicKey) =>
    getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
  const raw = async (a: anchor.web3.PublicKey) => new BN((await getAccount(conn, a)).amount.toString());

  let s: DevnetState;
  let raydium: Awaited<ReturnType<typeof loadSdk>>;
  let tILYA: anchor.web3.PublicKey; // asset vault
  let tUSD: anchor.web3.PublicKey; // второй токен пула
  let vaultPda: anchor.web3.PublicKey;
  let shareMint: anchor.web3.PublicKey;
  let vaultAuthority: anchor.web3.PublicKey;
  let vaultIlya: anchor.web3.PublicKey; // хранилище vault (asset)
  let vaultUsd: anchor.web3.PublicKey; // счёт vault для tUSD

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

  /** Собрать вызов swap_via_raydium по котировке SDK */
  const swapIx = async (
    inputMint: anchor.web3.PublicKey,
    amountIn: anchor.BN,
    minOut: anchor.BN | "quote",
    signer: anchor.web3.Keypair = payer,
  ) => {
    const q = await quoteSwap(raydium, s.pool.id, inputMint.toBase58(), amountIn, 1);
    const inputIsIlya = inputMint.equals(tILYA);
    const call = program.methods
      .swapViaRaydium(amountIn, minOut === "quote" ? q.minOut : minOut)
      .accountsPartial({
        admin: signer.publicKey,
        vault: vaultPda,
        vaultAuthority,
        inputTokenAccount: inputIsIlya ? vaultIlya : vaultUsd,
        outputTokenAccount: inputIsIlya ? vaultUsd : vaultIlya,
        clmmProgram: CLMM,
        ...q.accounts,
        tokenProgram: TOKEN_PROGRAM_ID,
        tokenProgram2022: TOKEN_2022_PROGRAM_ID,
        memoProgram: MEMO,
      })
      .remainingAccounts(q.remaining)
      .preInstructions([ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 })])
      .signers([signer]);
    return { call, q };
  };

  before(async function () {
    const st = loadDevnetState();
    if (!(await raydiumAvailable(conn, st))) {
      console.log("    ⏭  Raydium не найден в этой сети — запусти валидатор с клоном devnet:");
      console.log("       solana-test-validator --reset $(npx tsx scripts/localnet.ts)");
      this.skip();
    }
    s = st!;
    raydium = await loadSdk(conn);
    tILYA = new PublicKey(s.tokenA.mint);
    tUSD = new PublicKey(s.tokenB.mint);

    vaultPda = pda([Buffer.from("vault"), tILYA.toBuffer()]);
    shareMint = pda([Buffer.from("shares"), vaultPda.toBuffer()]);
    vaultAuthority = pda([Buffer.from("authority"), vaultPda.toBuffer()]);
    vaultIlya = ata(tILYA, vaultAuthority);
    vaultUsd = ata(tUSD, vaultAuthority);

    // Минты скопированы из devnet, их mint authority — наш кошелёк, поэтому локально можем выпустить токены
    const mine = await getOrCreateAssociatedTokenAccount(conn, payer, tILYA, admin);
    await mintTo(conn, payer, tILYA, mine.address, payer, 10_000 * D);

    if (!(await conn.getAccountInfo(vaultPda))) {
      await program.methods
        .initializeVault(units(1_000_000))
        .accountsPartial({ admin, assetMint: tILYA, vault: vaultPda, vaultAuthority, shareMint, vaultTokenAccount: vaultIlya, tokenProgram: TOKEN_PROGRAM_ID })
        .rpc();
    }
    // vault нужен счёт для второго токена (ATA vault_authority) — создаёт клиент
    await getOrCreateAssociatedTokenAccount(conn, payer, tUSD, vaultAuthority, true);

    // админ вносит 1000 tILYA в vault как обычный пользователь
    await program.methods
      .deposit(units(1000))
      .accountsPartial({
        owner: admin,
        vault: vaultPda,
        vaultAuthority,
        assetMint: tILYA,
        shareMint,
        vaultTokenAccount: vaultIlya,
        userAssetAccount: mine.address,
        userShareAccount: ata(shareMint, admin),
        position: pda([Buffer.from("position"), vaultPda.toBuffer(), admin.toBuffer()]),
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      .rpc();
  });

  it("min_amount_out = 0 запрещён → SlippageNotSet", async () => {
    const { call } = await swapIx(tILYA, units(100), new BN(0));
    await expectError(call.rpc(), /SlippageNotSet/);
  });

  it("слишком высокий минимум (в 2 раза больше котировки) → Raydium откатывает swap", async () => {
    const q = await quoteSwap(raydium, s.pool.id, tILYA.toBase58(), units(100), 1);
    const { call } = await swapIx(tILYA, units(100), q.expectedOut.muln(2));
    await expectError(call.rpc(), /TooLittleOutputReceived|SlippageExceeded|custom program error/);
  });

  it("не админ не может двигать деньги vault → Unauthorized", async () => {
    const stranger = Keypair.generate();
    const { call } = await swapIx(tILYA, units(100), "quote", stranger);
    await expectError(call.rpc(), /Unauthorized/);
  });

  it("swap 100 tILYA → tUSD: получено ≥ min_amount_out", async () => {
    const ilyaBefore = await raw(vaultIlya);
    const usdBefore = await raw(vaultUsd);
    const { call, q } = await swapIx(tILYA, units(100), "quote");
    const sig = await call.rpc();
    const got = (await raw(vaultUsd)).sub(usdBefore);
    console.log(`      котировка ${q.expectedOut.toNumber() / D}, минимум ${q.minOut.toNumber() / D}, получено ${got.toNumber() / D} tUSD`);
    console.log(`      tx ${sig.slice(0, 20)}...`);
    assert.ok(ilyaBefore.sub(await raw(vaultIlya)).eq(units(100)), "списано ровно 100 tILYA");
    assert.ok(got.gte(q.minOut), "получено не меньше минимума");
  });

  it("swap обратно: весь tUSD → tILYA", async () => {
    const usd = await raw(vaultUsd);
    const ilyaBefore = await raw(vaultIlya);
    const { call, q } = await swapIx(tUSD, usd, "quote");
    await call.rpc();
    const got = (await raw(vaultIlya)).sub(ilyaBefore);
    console.log(`      ${usd.toNumber() / D} tUSD → ${got.toNumber() / D} tILYA (минимум ${q.minOut.toNumber() / D})`);
    assert.equal((await raw(vaultUsd)).toNumber(), 0);
    assert.ok(got.gte(q.minOut));
  });

  it("после круга swap'ов vault потерял комиссию — полный вывод упирается в InsufficientLiquidity", async () => {
    const v = await program.account.vaultConfig.fetch(vaultPda);
    const liquid = await raw(vaultIlya);
    console.log(`      учёт: ${v.totalAssets.toNumber() / D}, реально в хранилище: ${liquid.toNumber() / D} tILYA`);
    assert.ok(liquid.lt(v.totalAssets), "комиссия пула и price impact съели часть токенов");

    const withdraw = (shares: anchor.BN) =>
      program.methods
        .withdraw(shares)
        .accountsPartial({
          owner: admin,
          vault: vaultPda,
          vaultAuthority,
          assetMint: tILYA,
          shareMint,
          vaultTokenAccount: vaultIlya,
          userAssetAccount: ata(tILYA, admin),
          userShareAccount: ata(shareMint, admin),
          position: pda([Buffer.from("position"), vaultPda.toBuffer(), admin.toBuffer()]),
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .rpc();
    await expectError(withdraw(v.totalShares), /InsufficientLiquidity/);
    await withdraw(units(900)); // частичный вывод работает
  });
});
