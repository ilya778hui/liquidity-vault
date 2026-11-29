// Всё, что сайт делает с блокчейном: чтение vault и пула Raydium, сборка и отправка транзакций.
import * as anchor from "@anchor-lang/core";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SYSVAR_RENT_PUBKEY,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  DEVNET_PROGRAM_ID,
  getPdaExBitmapAccount,
  getPdaPersonalPositionAddress,
  getPdaProtocolPositionAddress,
  getPdaTickArrayAddress,
  PoolUtils,
  Raydium,
  TickArrayUtil,
  TickUtil,
} from "@raydium-io/raydium-sdk-v2";
import BN from "bn.js";
import Decimal from "decimal.js";
import config from "./generated/config.json";
import idl from "./generated/vault.json";

export const CFG = config;
export const CLMM = DEVNET_PROGRAM_ID.CLMM_PROGRAM_ID;
const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
export const DECIMALS = config.tokenA.decimals;
export const connection = new Connection(config.rpc, "confirmed");

export const explorerTx = (sig: string) =>
  `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent(config.rpc)}`;

// ------------------------------------------------------------------ числа
export const toUi = (raw: BN | bigint | number | string) => new Decimal(raw.toString()).div(10 ** DECIMALS);
export const toRaw = (ui: string | number) => new BN(new Decimal(ui || 0).mul(10 ** DECIMALS).toFixed(0));
export const fmt = (d: Decimal | number, dp = 2) =>
  new Decimal(d).toNumber().toLocaleString("ru-RU", { minimumFractionDigits: dp, maximumFractionDigits: dp });

// ------------------------------------------------------------------ Phantom
type PhantomProvider = {
  publicKey: PublicKey | null;
  isPhantom?: boolean;
  connect: () => Promise<{ publicKey: PublicKey }>;
  disconnect: () => Promise<void>;
  signTransaction: (tx: Transaction) => Promise<Transaction>;
  on: (e: string, cb: (a: unknown) => void) => void;
};
export function phantom(): PhantomProvider | null {
  const w = window as any;
  const p = w.phantom?.solana ?? w.solana;
  return p?.isPhantom ? p : null;
}

// ------------------------------------------------------------------ программа vault
const readonlyWallet = {
  publicKey: Keypair.generate().publicKey,
  signTransaction: async <T,>(t: T) => t,
  signAllTransactions: async <T,>(t: T[]) => t,
};
const provider = new anchor.AnchorProvider(connection, readonlyWallet as any, { commitment: "confirmed" });
export const program = new anchor.Program(idl as anchor.Idl, provider) as any;
export const PROGRAM_ID: PublicKey = program.programId;

const pda = (seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
export const tILYA = new PublicKey(config.tokenA.mint);
export const tUSD = new PublicKey(config.tokenB.mint);
export const VAULT = pda([Buffer.from("vault"), tILYA.toBuffer()]);
export const SHARE_MINT = pda([Buffer.from("shares"), VAULT.toBuffer()]);
export const AUTHORITY = pda([Buffer.from("authority"), VAULT.toBuffer()]);
export const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true, TOKEN_PROGRAM_ID);
const positionPda = (owner: PublicKey) => pda([Buffer.from("position"), VAULT.toBuffer(), owner.toBuffer()]);
const lpPda = (nft: PublicKey) => pda([Buffer.from("lp"), VAULT.toBuffer(), nft.toBuffer()]);

// ------------------------------------------------------------------ Raydium SDK (только чтение)
// Фикс SDK: пул без tick arrays ломал getPoolInfoFromRpc
const origFetchTicks = PoolUtils.fetchMultiplePoolTickArrays.bind(PoolUtils);
PoolUtils.fetchMultiplePoolTickArrays = async (args) => {
  const res = await origFetchTicks(args);
  for (const p of args.poolKeys) res[p.id.toString()] ??= {};
  return res;
};
let sdkPromise: Promise<Raydium> | null = null;
const sdk = () =>
  (sdkPromise ??= Raydium.load({ connection, cluster: "devnet", disableFeatureCheck: true, disableLoadToken: true }));

// ------------------------------------------------------------------ чтение состояния
export type LpView = {
  address: PublicKey;
  nftMint: PublicKey;
  tickLower: number;
  tickUpper: number;
  priceLower: number;
  priceUpper: number;
  inRange: boolean;
};

export type Snapshot = {
  admin: PublicKey;
  paused: boolean;
  totalAssets: Decimal;
  totalShares: Decimal;
  sharePrice: Decimal;
  vaultIlya: Decimal;
  vaultUsd: Decimal;
  pool: {
    price: number;
    tick: number;
    tickSpacing: number;
    mint0: PublicKey;
    mint1: PublicKey;
    sym0: string;
    sym1: string;
    reserve0: number;
    reserve1: number;
  };
  lps: LpView[];
  user?: { sol: number; ilya: Decimal; usd: Decimal; shares: Decimal; deposited: Decimal };
};

async function tokenBal(addr: PublicKey): Promise<Decimal> {
  const r = await connection.getTokenAccountBalance(addr).catch(() => null);
  return r ? toUi(r.value.amount) : new Decimal(0);
}

const symOf = (mint: string) => (mint === config.tokenA.mint ? config.tokenA.symbol : config.tokenB.symbol);
const tickToPrice = (t: number) => TickUtil.tickToPrice(t, DECIMALS, DECIMALS).toNumber();

export async function loadSnapshot(user?: PublicKey | null): Promise<Snapshot> {
  const raydium = await sdk();
  const [v, { poolInfo, computePoolInfo }] = await Promise.all([
    program.account.vaultConfig.fetch(VAULT),
    raydium.clmm.getPoolInfoFromRpc(config.pool.id),
  ]);
  const totalAssets = toUi(v.totalAssets);
  const totalShares = toUi(v.totalShares);
  const tick = computePoolInfo.tickCurrent as number;

  const lpAccounts = await program.account.lpPosition.all([{ memcmp: { offset: 8, bytes: VAULT.toBase58() } }]);
  const lps: LpView[] = lpAccounts.map((a: any) => ({
    address: a.publicKey,
    nftMint: a.account.nftMint,
    tickLower: a.account.tickLower,
    tickUpper: a.account.tickUpper,
    priceLower: tickToPrice(a.account.tickLower),
    priceUpper: tickToPrice(a.account.tickUpper),
    inRange: tick >= a.account.tickLower && tick < a.account.tickUpper,
  }));

  const snap: Snapshot = {
    admin: v.admin,
    paused: v.paused,
    totalAssets,
    totalShares,
    // как в программе: (total_assets + 1) / (total_shares + 1) в минимальных единицах
    sharePrice: new Decimal(v.totalAssets.toString()).plus(1).div(new Decimal(v.totalShares.toString()).plus(1)),
    vaultIlya: await tokenBal(ata(tILYA, AUTHORITY)),
    vaultUsd: await tokenBal(ata(tUSD, AUTHORITY)),
    pool: {
      price: poolInfo.price,
      tick,
      tickSpacing: poolInfo.config.tickSpacing,
      mint0: new PublicKey(poolInfo.mintA.address),
      mint1: new PublicKey(poolInfo.mintB.address),
      sym0: symOf(poolInfo.mintA.address),
      sym1: symOf(poolInfo.mintB.address),
      reserve0: poolInfo.mintAmountA / 10 ** DECIMALS,
      reserve1: poolInfo.mintAmountB / 10 ** DECIMALS,
    },
    lps,
  };

  if (user) {
    const pos = await program.account.userPosition.fetchNullable(positionPda(user));
    snap.user = {
      sol: (await connection.getBalance(user)) / 1e9,
      ilya: await tokenBal(ata(tILYA, user)),
      usd: await tokenBal(ata(tUSD, user)),
      shares: await tokenBal(ata(SHARE_MINT, user)),
      deposited: pos ? toUi(pos.deposited) : new Decimal(0),
    };
  }
  return snap;
}

/** Та же формула, что в программе (округление вниз). */
export function previewShares(amount: BN, s: Snapshot): BN {
  const ta = new BN(new Decimal(s.totalAssets).mul(10 ** DECIMALS).toFixed(0));
  const ts = new BN(new Decimal(s.totalShares).mul(10 ** DECIMALS).toFixed(0));
  return amount.mul(ts.addn(1)).div(ta.addn(1));
}
export function previewAssets(shares: BN, s: Snapshot): BN {
  const ta = new BN(new Decimal(s.totalAssets).mul(10 ** DECIMALS).toFixed(0));
  const ts = new BN(new Decimal(s.totalShares).mul(10 ** DECIMALS).toFixed(0));
  return shares.mul(ta.addn(1)).div(ts.addn(1));
}

// ------------------------------------------------------------------ отправка
async function send(user: PublicKey, ixs: TransactionInstruction[], extraSigners: Keypair[] = [], cu = 400_000) {
  const wallet = phantom();
  if (!wallet) throw new Error("Phantom не найден");
  // Своя priority fee: тогда Phantom не переписывает транзакцию (не меняет blockhash на blockhash своей сети)
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: cu }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }),
    ...ixs,
  );
  tx.feePayer = user;
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  const signedByWallet = await wallet.signTransaction(tx);
  const signed = Transaction.from(signedByWallet.serialize({ requireAllSignatures: false }));
  if (signed.recentBlockhash !== blockhash) {
    throw new Error(
      "Phantom подменил blockhash на blockhash другой сети. В Phantom: Настройки → Настройки разработчика → Режим Testnet → оставьте отмеченной только Solana Localnet.",
    );
  }
  extraSigners.forEach((k) => signed.partialSign(k));
  const sig = await connection.sendRawTransaction(signed.serialize());
  const res = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error(`Транзакция отклонена: ${JSON.stringify(res.value.err)}`);
  return sig;
}

// ------------------------------------------------------------------ пользователь
export async function deposit(user: PublicKey, amountUi: string) {
  const ix = await program.methods
    .deposit(toRaw(amountUi))
    .accountsPartial({
      owner: user,
      vault: VAULT,
      vaultAuthority: AUTHORITY,
      assetMint: tILYA,
      shareMint: SHARE_MINT,
      vaultTokenAccount: ata(tILYA, AUTHORITY),
      userAssetAccount: ata(tILYA, user),
      userShareAccount: ata(SHARE_MINT, user),
      position: positionPda(user),
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return send(user, [ix]);
}

export async function withdraw(user: PublicKey, sharesUi: string) {
  const ix = await program.methods
    .withdraw(toRaw(sharesUi))
    .accountsPartial({
      owner: user,
      vault: VAULT,
      vaultAuthority: AUTHORITY,
      assetMint: tILYA,
      shareMint: SHARE_MINT,
      vaultTokenAccount: ata(tILYA, AUTHORITY),
      userAssetAccount: ata(tILYA, user),
      userShareAccount: ata(SHARE_MINT, user),
      position: positionPda(user),
      tokenProgram: TOKEN_PROGRAM_ID,
    })
    .instruction();
  return send(user, [ix]);
}

// ------------------------------------------------------------------ стратегия (админ)
export async function setPaused(admin: PublicKey, paused: boolean) {
  const ix = await program.methods.setPaused(paused).accountsPartial({ admin, vault: VAULT }).instruction();
  return send(admin, [ix]);
}

export async function quoteSwap(inputMint: PublicKey, amountUi: string, slippagePct: number) {
  const raydium = await sdk();
  const { poolInfo, poolKeys, computePoolInfo, tickData } = await raydium.clmm.getPoolInfoFromRpc(config.pool.id);
  const inputIsA = poolInfo.mintA.address === inputMint.toBase58();
  const q = PoolUtils.computeAmountOutFormat({
    poolInfo: computePoolInfo,
    tickarrayBitmapExtension: computePoolInfo.exBitmapInfo,
    tickArrayCache: tickData[config.pool.id],
    amountIn: toRaw(amountUi),
    tokenOut: inputIsA ? poolInfo.mintB : poolInfo.mintA,
    slippage: slippagePct / 100,
    epochInfo: await raydium.fetchEpochInfo(),
    blockTimestamp: Math.floor(Date.now() / 1000),
  });
  return {
    expectedOut: q.amountOut.amount.raw as BN,
    minOut: q.minAmountOut.amount.raw as BN,
    priceImpact: Number(q.priceImpact.toFixed(4)),
    remaining: [getPdaExBitmapAccount(CLMM, new PublicKey(config.pool.id)).publicKey, ...q.remainingAccounts],
    accounts: {
      ammConfig: new PublicKey(poolKeys.config.id),
      poolState: new PublicKey(config.pool.id),
      inputVault: new PublicKey(inputIsA ? poolKeys.vault.A : poolKeys.vault.B),
      outputVault: new PublicKey(inputIsA ? poolKeys.vault.B : poolKeys.vault.A),
      observationState: new PublicKey(computePoolInfo.observationId),
      inputVaultMint: new PublicKey(inputIsA ? poolInfo.mintA.address : poolInfo.mintB.address),
      outputVaultMint: new PublicKey(inputIsA ? poolInfo.mintB.address : poolInfo.mintA.address),
    },
  };
}

export async function vaultSwap(admin: PublicKey, inputMint: PublicKey, amountUi: string, slippagePct: number) {
  const q = await quoteSwap(inputMint, amountUi, slippagePct);
  const outputMint = inputMint.equals(tILYA) ? tUSD : tILYA;
  const ix = await program.methods
    .swapViaRaydium(toRaw(amountUi), q.minOut)
    .accountsPartial({
      admin,
      vault: VAULT,
      vaultAuthority: AUTHORITY,
      inputTokenAccount: ata(inputMint, AUTHORITY),
      outputTokenAccount: ata(outputMint, AUTHORITY),
      clmmProgram: CLMM,
      ...q.accounts,
      tokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram2022: TOKEN_2022_PROGRAM_ID,
      memoProgram: MEMO,
    })
    .remainingAccounts(q.remaining.map((pubkey) => ({ pubkey, isWritable: true, isSigner: false })))
    .instruction();
  return send(admin, [ix], [], 600_000);
}

function positionAccounts(nft: PublicKey, lower: number, upper: number, spacing: number) {
  const pool = new PublicKey(config.pool.id);
  const lowerStart = TickArrayUtil.getTickArrayStartIndex(lower, spacing);
  const upperStart = TickArrayUtil.getTickArrayStartIndex(upper, spacing);
  return {
    lowerStart,
    upperStart,
    tickArrayLower: getPdaTickArrayAddress(CLMM, pool, lowerStart).publicKey,
    tickArrayUpper: getPdaTickArrayAddress(CLMM, pool, upperStart).publicKey,
    protocolPosition: getPdaProtocolPositionAddress(CLMM, pool, lower, upper).publicKey,
    personalPosition: getPdaPersonalPositionAddress(CLMM, nft).publicKey,
    positionNftAccount: getAssociatedTokenAddressSync(nft, AUTHORITY, true, TOKEN_2022_PROGRAM_ID),
  };
}

/** Диапазон ±widthPct% вокруг текущей цены, выровненный по tickSpacing. */
export function rangeAround(s: Snapshot, widthPct: number) {
  const sp = s.pool.tickSpacing;
  // 1 тик ≈ 0.01% цены → ширина в тиках
  const half = Math.max(sp, Math.round(Math.log(1 + widthPct / 100) / Math.log(1.0001) / sp) * sp);
  const base = Math.floor(s.pool.tick / sp) * sp;
  return { lower: base - half, upper: base + half + sp };
}

export async function openLp(admin: PublicKey, s: Snapshot, widthPct: number, amount0Ui: string) {
  const { lower, upper } = rangeAround(s, widthPct);
  const nft = Keypair.generate();
  const p = positionAccounts(nft.publicKey, lower, upper, s.pool.tickSpacing);
  const acc1 = ata(s.pool.mint1, AUTHORITY);
  const bal1 = await connection.getTokenAccountBalance(acc1);
  const ix = await program.methods
    .openLpPosition(lower, upper, p.lowerStart, p.upperStart, new BN(0), toRaw(amount0Ui), new BN(bal1.value.amount), true)
    .accountsPartial({
      admin,
      vault: VAULT,
      vaultAuthority: AUTHORITY,
      lpPosition: lpPda(nft.publicKey),
      positionNftMint: nft.publicKey,
      positionNftAccount: p.positionNftAccount,
      clmmProgram: CLMM,
      poolState: new PublicKey(config.pool.id),
      protocolPosition: p.protocolPosition,
      tickArrayLower: p.tickArrayLower,
      tickArrayUpper: p.tickArrayUpper,
      personalPosition: p.personalPosition,
      tokenAccount0: ata(s.pool.mint0, AUTHORITY),
      tokenAccount1: acc1,
      tokenVault0: new PublicKey(s.pool.mint0.toBase58() === config.pool.mintA ? config.pool.vaultA : config.pool.vaultB),
      tokenVault1: new PublicKey(s.pool.mint1.toBase58() === config.pool.mintB ? config.pool.vaultB : config.pool.vaultA),
      vault0Mint: s.pool.mint0,
      vault1Mint: s.pool.mint1,
      rent: SYSVAR_RENT_PUBKEY,
      tokenProgram: TOKEN_PROGRAM_ID,
      tokenProgram2022: TOKEN_2022_PROGRAM_ID,
    })
    .instruction();
  return send(admin, [ix], [nft], 800_000);
}

function manageAccounts(admin: PublicKey, s: Snapshot, lp: LpView) {
  const p = positionAccounts(lp.nftMint, lp.tickLower, lp.tickUpper, s.pool.tickSpacing);
  return {
    admin,
    vault: VAULT,
    vaultAuthority: AUTHORITY,
    lpPosition: lp.address,
    positionNftMint: lp.nftMint,
    positionNftAccount: p.positionNftAccount,
    personalPosition: p.personalPosition,
    clmmProgram: CLMM,
    poolState: new PublicKey(config.pool.id),
    protocolPosition: p.protocolPosition,
    tokenVault0: new PublicKey(s.pool.mint0.toBase58() === config.pool.mintA ? config.pool.vaultA : config.pool.vaultB),
    tokenVault1: new PublicKey(s.pool.mint1.toBase58() === config.pool.mintB ? config.pool.vaultB : config.pool.vaultA),
    tickArrayLower: p.tickArrayLower,
    tickArrayUpper: p.tickArrayUpper,
    recipientTokenAccount0: ata(s.pool.mint0, AUTHORITY),
    recipientTokenAccount1: ata(s.pool.mint1, AUTHORITY),
    vault0Mint: s.pool.mint0,
    vault1Mint: s.pool.mint1,
    tokenProgram: TOKEN_PROGRAM_ID,
    tokenProgram2022: TOKEN_2022_PROGRAM_ID,
    memoProgram: MEMO,
  };
}

export async function collectFees(admin: PublicKey, s: Snapshot, lp: LpView) {
  const ix = await program.methods.collectLpFees().accountsPartial(manageAccounts(admin, s, lp)).instruction();
  return send(admin, [ix], [], 600_000);
}

export async function closeLp(admin: PublicKey, s: Snapshot, lp: LpView, onlyIfOutOfRange: boolean) {
  const ix = await program.methods
    .closeLpPosition(new BN(0), new BN(0), onlyIfOutOfRange)
    .accountsPartial(manageAccounts(admin, s, lp))
    .instruction();
  return send(admin, [ix], [], 800_000);
}

/** Ребалансировка: закрыть вышедшую позицию (программа проверит, что цена вне диапазона)
 *  и открыть новую той же ширины вокруг текущей цены. */
export async function rebalance(admin: PublicKey, s: Snapshot, lp: LpView, amount0Ui: string) {
  const closeSig = await closeLp(admin, s, lp, true);
  const fresh = await loadSnapshot(admin);
  const widthPct = (Math.pow(1.0001, (lp.tickUpper - lp.tickLower) / 2) - 1) * 100;
  const openSig = await openLp(admin, fresh, widthPct, amount0Ui);
  return [closeSig, openSig];
}

/** Ошибку программы — в понятный текст */
export function explainError(e: any): string {
  const text = String(e?.message ?? e) + JSON.stringify(e?.logs ?? []);
  const known = (idl as any).errors as { name: string; msg: string; code: number }[];
  for (const err of known) {
    if (text.includes(err.name) || text.includes(`"Custom":${err.code}`) || text.includes(`0x${err.code.toString(16)}`))
      return err.msg;
  }
  if (text.includes("User rejected")) return "Подпись отменена в Phantom";
  if (text.includes("insufficient")) return "Недостаточно средств";
  return String(e?.message ?? e).slice(0, 220);
}
