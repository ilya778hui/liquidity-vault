/**
 * Неделя 11 — свои тестовые токены и CLMM-пул Raydium в devnet.
 *
 * Команды (по порядку):
 *   npx tsx scripts/week11.ts tokens              — создать 2 тестовых токена (tILYA, tUSD) и наминтить себе
 *   npx tsx scripts/week11.ts pool                — создать CLMM-пул tILYA/tUSD, цена 1:1
 *   npx tsx scripts/week11.ts liquidity [кол-во]  — открыть позицию ±10% от цены (по умолчанию 10000 tILYA)
 *   npx tsx scripts/week11.ts swap [кол-во] [A|B] [slippage%] — обмен через пул (по умолчанию 100 tILYA → tUSD, 1%)
 *   npx tsx scripts/week11.ts info                — состояние пула и балансы
 *
 * Все адреса сохраняются в devnet.json (корень проекта) — они пригодятся в неделях 12–14.
 * RPC можно поменять: RPC_URL=https://... npx tsx scripts/week11.ts info
 */
import fs from "fs";
import os from "os";
import path from "path";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import {
  createMint,
  getMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import {
  ApiV3Token,
  ClmmConfigInfo,
  ClmmConfigLayout,
  DEVNET_PROGRAM_ID,
  getPdaAmmConfigId,
  PoolUtils,
  Raydium,
  TickUtil,
  TxVersion,
} from "@raydium-io/raydium-sdk-v2";
import BN from "bn.js";
import Decimal from "decimal.js";

const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const CLMM_PROGRAM = DEVNET_PROGRAM_ID.CLMM_PROGRAM_ID; // DRayAUgENGQBKVaX8owNhgzkEDyoHTGVEGHVJT1E9pfH
const STATE_FILE = path.join(process.cwd(), "devnet.json");
const DECIMALS = 6;

// ---------- общие помощники ----------

type State = {
  wallet?: string;
  tokenA?: { mint: string; symbol: string; decimals: number };
  tokenB?: { mint: string; symbol: string; decimals: number };
  ammConfig?: { id: string; index: number; tickSpacing: number; tradeFeeRate: number };
  pool?: { id: string; mintA: string; mintB: string; vaultA: string; vaultB: string; observation: string };
  position?: { nftMint: string; tickLower: number; tickUpper: number };
};

const loadState = (): State => (fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : {});
const saveState = (s: State) => fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2) + "\n");

function loadWallet(): Keypair {
  const file = process.env.WALLET || path.join(os.homedir(), ".config/solana/id.json");
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
}

const connection = new Connection(RPC_URL, "confirmed");
const wallet = loadWallet();
const explorer = (kind: "tx" | "address", id: string) => `https://explorer.solana.com/${kind}/${id}?cluster=devnet`;
const ui = (raw: BN | bigint | string | number, decimals = DECIMALS) =>
  new Decimal(raw.toString()).div(new Decimal(10).pow(decimals)).toFixed(decimals);
const raw = (amount: string | number, decimals = DECIMALS) =>
  new BN(new Decimal(amount).mul(new Decimal(10).pow(decimals)).toFixed(0));

// Фикс SDK: у нового пула ещё нет ни одного tick array, и getPoolInfoFromRpc падает
// на Object.values(undefined). Подставляем пустой объект для таких пулов.
const origFetchTicks = PoolUtils.fetchMultiplePoolTickArrays.bind(PoolUtils);
PoolUtils.fetchMultiplePoolTickArrays = async (args) => {
  const res = await origFetchTicks(args);
  for (const p of args.poolKeys) res[p.id.toString()] ??= {};
  return res;
};

async function initSdk() {
  return Raydium.load({
    owner: wallet,
    connection,
    cluster: "devnet",
    disableFeatureCheck: true,
    disableLoadToken: true, // в devnet нет списка токенов — информацию о минтах даём сами
    blockhashCommitment: "finalized",
  });
}

function need<T>(v: T | undefined, msg: string): T {
  if (v === undefined || v === null) {
    console.error("❌ " + msg);
    process.exit(1);
  }
  return v;
}

function apiToken(mint: string, symbol: string, decimals: number): ApiV3Token {
  return {
    chainId: 103,
    address: mint,
    programId: TOKEN_PROGRAM_ID.toBase58(),
    logoURI: "",
    symbol,
    name: symbol,
    decimals,
    tags: [],
    extensions: {},
  };
}

async function tokenBalance(mint: string): Promise<string> {
  const res = await connection.getParsedTokenAccountsByOwner(wallet.publicKey, { mint: new PublicKey(mint) });
  const total = res.value.reduce(
    (acc, a) => acc + BigInt(a.account.data.parsed.info.tokenAmount.amount as string),
    0n,
  );
  return ui(total);
}

// ---------- 1. токены ----------

async function cmdTokens() {
  const s = loadState();
  if (s.tokenA && s.tokenB) {
    console.log("Токены уже созданы:", s.tokenA.mint, s.tokenB.mint);
    return;
  }
  const make = async (symbol: string) => {
    const mint = await createMint(connection, wallet, wallet.publicKey, null, DECIMALS);
    const ata = await getOrCreateAssociatedTokenAccount(connection, wallet, mint, wallet.publicKey);
    await mintTo(connection, wallet, mint, ata.address, wallet, BigInt(1_000_000) * 10n ** BigInt(DECIMALS));
    console.log(`✅ ${symbol}: ${mint.toBase58()}  (наминчено 1 000 000 на ${ata.address.toBase58()})`);
    return { mint: mint.toBase58(), symbol, decimals: DECIMALS };
  };
  s.wallet = wallet.publicKey.toBase58();
  s.tokenA = await make("tILYA");
  s.tokenB = await make("tUSD");
  saveState(s);
  console.log("Сохранено в devnet.json");
}

// ---------- 2. пул ----------

async function findAmmConfigs(): Promise<ClmmConfigInfo[]> {
  // AmmConfig — PDA ["amm_config", index(u16 BE)]. Читаем индексы 0..15 прямо из блокчейна (без API).
  const ids = Array.from({ length: 16 }, (_, i) => getPdaAmmConfigId(CLMM_PROGRAM, i).publicKey);
  const infos = await connection.getMultipleAccountsInfo(ids);
  const res: ClmmConfigInfo[] = [];
  infos.forEach((info, i) => {
    if (!info || !info.owner.equals(CLMM_PROGRAM)) return;
    const d = ClmmConfigLayout.decode(info.data);
    res.push({
      id: ids[i],
      index: d.index,
      protocolFeeRate: d.protocolFeeRate,
      tradeFeeRate: d.tradeFeeRate,
      tickSpacing: d.tickSpacing,
      fundFeeRate: d.fundFeeRate,
      fundOwner: d.fundOwner.toBase58(),
      description: "",
    });
  });
  return res;
}

async function cmdPool() {
  const s = loadState();
  const A = need(s.tokenA, "Сначала: npx tsx scripts/week11.ts tokens");
  const B = need(s.tokenB, "Сначала: npx tsx scripts/week11.ts tokens");
  if (s.pool) {
    console.log("Пул уже создан:", s.pool.id);
    return;
  }

  let configs = await findAmmConfigs();
  const raydium = await initSdk();
  if (!configs.length) {
    // запасной путь — devnet API Raydium
    const api = await raydium.api.getClmmConfigs();
    configs = api.map((c) => ({ ...c, id: new PublicKey(c.id), fundOwner: "", description: "" }));
  }
  if (!configs.length) throw new Error("В devnet не найдено ни одного AmmConfig Raydium CLMM");
  console.log("Доступные AmmConfig (комиссия / tickSpacing):");
  configs.forEach((c) =>
    console.log(`  #${c.index}  fee ${(c.tradeFeeRate / 10_000).toFixed(2)}%  tickSpacing ${c.tickSpacing}  ${c.id.toBase58()}`),
  );
  // Берём конфиг с tickSpacing 10 (как пулы стейблов 0.05%), иначе первый попавшийся
  const cfg = configs.find((c) => c.tickSpacing === 10) ?? configs[0];
  console.log(`Выбран #${cfg.index}: fee ${(cfg.tradeFeeRate / 10_000).toFixed(2)}%, tickSpacing ${cfg.tickSpacing}`);

  const { execute, extInfo } = await raydium.clmm.createPool({
    programId: CLMM_PROGRAM,
    mint1: apiToken(A.mint, A.symbol, A.decimals),
    mint2: apiToken(B.mint, B.symbol, B.decimals),
    ammConfig: cfg,
    initialPrice: new Decimal(1), // 1 tILYA = 1 tUSD
    txVersion: TxVersion.V0,
  });
  const { txId } = await execute({ sendAndConfirm: true });
  const a = extInfo.address;
  s.ammConfig = { id: cfg.id.toBase58(), index: cfg.index, tickSpacing: cfg.tickSpacing, tradeFeeRate: cfg.tradeFeeRate };
  s.pool = {
    id: a.id,
    mintA: a.mintA.address,
    mintB: a.mintB.address,
    vaultA: a.vault.A,
    vaultB: a.vault.B,
    observation: a.observationId,
  };
  saveState(s);
  console.log("✅ Пул создан:", a.id);
  console.log("   tx:", explorer("tx", txId));
  console.log("   (mintA пула — меньший адрес, Raydium сортирует минты сам)");
}

// ---------- 3. ликвидность ----------

async function cmdLiquidity(amountArg?: string) {
  const s = loadState();
  const pool = need(s.pool, "Сначала: npx tsx scripts/week11.ts pool");
  const A = need(s.tokenA, "нет токенов");
  const raydium = await initSdk();
  const { poolInfo, poolKeys } = await raydium.clmm.getPoolInfoFromRpc(pool.id);

  // Диапазон ±10% от текущей цены (цена = сколько mintB за 1 mintA)
  const price = new Decimal(poolInfo.price);
  const tickOf = (p: Decimal) =>
    TickUtil.getPriceAndTick({
      price: p,
      mintADecimals: poolInfo.mintA.decimals,
      mintBDecimals: poolInfo.mintB.decimals,
      zeroForOne: true,
      tickSpacing: poolInfo.config.tickSpacing,
    }).tick;
  const tickLower = tickOf(price.mul(0.9));
  const tickUpper = tickOf(price.mul(1.1));

  // Вносим tILYA как базу; второй токен посчитает SDK
  const base: "MintA" | "MintB" = poolInfo.mintA.address === A.mint ? "MintA" : "MintB";
  const baseToken = base === "MintA" ? poolInfo.mintA : poolInfo.mintB;
  const amount = raw(amountArg ?? "10000", baseToken.decimals);
  const epochInfo = await raydium.fetchEpochInfo();
  const calc = await PoolUtils.getLiquidityAmountOutFromAmountIn({
    poolInfo,
    inputA: base === "MintA",
    tickLower,
    tickUpper,
    amount,
    slippage: 0,
    add: true,
    amountHasFee: true,
    epochInfo,
  });
  const otherMax = (base === "MintA" ? calc.amountSlippageB : calc.amountSlippageA).amount.muln(102).divn(100); // +2% запас

  console.log(`Цена: ${price.toFixed(6)}  диапазон тиков [${tickLower}, ${tickUpper}]`);
  console.log(`Вносим ${ui(amount, baseToken.decimals)} ${A.symbol} + до ${ui(otherMax)} второго токена`);

  const { execute, extInfo } = await raydium.clmm.openPositionFromBase({
    poolInfo,
    poolKeys,
    tickLower,
    tickUpper,
    base,
    baseAmount: amount,
    otherAmountMax: otherMax,
    ownerInfo: { useSOLBalance: false },
    nft2022: true,
    txVersion: TxVersion.V0,
    computeBudgetConfig: { units: 600_000, microLamports: 10_000 },
  });
  const { txId } = await execute({ sendAndConfirm: true });
  s.position = { nftMint: extInfo.nftMint.toBase58(), tickLower, tickUpper };
  saveState(s);
  console.log("✅ Позиция открыта, NFT позиции:", extInfo.nftMint.toBase58());
  console.log("   tx:", explorer("tx", txId));
}

// ---------- 4. swap ----------

async function cmdSwap(amountArg = "100", dir = "A", slippageArg = "1") {
  const s = loadState();
  const pool = need(s.pool, "Сначала: npx tsx scripts/week11.ts pool");
  const A = need(s.tokenA, "нет токенов");
  const B = need(s.tokenB, "нет токенов");
  const [tin, tout] = dir.toUpperCase() === "B" ? [B, A] : [A, B];

  const raydium = await initSdk();
  const { poolInfo, poolKeys, computePoolInfo, tickData } = await raydium.clmm.getPoolInfoFromRpc(pool.id);
  const amountIn = raw(amountArg, tin.decimals);
  const slippage = Number(slippageArg) / 100;
  const tokenOut = poolInfo.mintA.address === tout.mint ? poolInfo.mintA : poolInfo.mintB;

  const quote = PoolUtils.computeAmountOutFormat({
    poolInfo: computePoolInfo,
    tickarrayBitmapExtension: computePoolInfo.exBitmapInfo,
    tickArrayCache: tickData[pool.id],
    amountIn,
    tokenOut,
    slippage,
    epochInfo: await raydium.fetchEpochInfo(),
    blockTimestamp: Math.floor(Date.now() / 1000),
  });
  const out = quote.amountOut.amount.raw;
  const minOut = quote.minAmountOut.amount.raw;
  console.log(`Котировка: ${ui(amountIn)} ${tin.symbol} → ~${ui(out)} ${tout.symbol}`);
  console.log(`Минимум с учётом slippage ${slippageArg}%: ${ui(minOut)} ${tout.symbol}`);
  console.log(`Влияние на цену: ${quote.priceImpact.toFixed(4)}%`);

  const before = [await tokenBalance(tin.mint), await tokenBalance(tout.mint)];
  const { execute } = await raydium.clmm.swap({
    poolInfo,
    poolKeys,
    inputMint: tin.mint,
    amountIn,
    amountOutMin: minOut, // если пул отдаст меньше — транзакция откатится
    observationId: computePoolInfo.observationId,
    ownerInfo: { useSOLBalance: false },
    remainingAccounts: quote.remainingAccounts,
    txVersion: TxVersion.V0,
  });
  const { txId } = await execute({ sendAndConfirm: true });
  const after = [await tokenBalance(tin.mint), await tokenBalance(tout.mint)];
  console.log("✅ Swap выполнен:", explorer("tx", txId));
  console.log(`   ${tin.symbol}: ${before[0]} → ${after[0]}`);
  console.log(`   ${tout.symbol}: ${before[1]} → ${after[1]}`);
}

// ---------- 5. info ----------

async function cmdInfo() {
  const s = loadState();
  console.log("Кошелёк:", wallet.publicKey.toBase58());
  console.log("SOL:", (await connection.getBalance(wallet.publicKey)) / LAMPORTS_PER_SOL);
  for (const t of [s.tokenA, s.tokenB]) {
    if (!t) continue;
    const m = await getMint(connection, new PublicKey(t.mint));
    console.log(`${t.symbol}: ${t.mint}  supply ${ui(m.supply)}  у меня ${await tokenBalance(t.mint)}`);
  }
  if (!s.pool) return console.log("Пул ещё не создан");
  const raydium = await initSdk();
  const { poolInfo, rpcPoolInfo } = await raydium.clmm.getPoolInfoFromRpc(s.pool.id);
  const sym = (m: string) => (m === s.tokenA?.mint ? s.tokenA.symbol : s.tokenB?.symbol);
  console.log("\nПул:", s.pool.id, explorer("address", s.pool.id));
  console.log(`  ${sym(poolInfo.mintA.address)}/${sym(poolInfo.mintB.address)}  цена ${poolInfo.price.toFixed(6)}`);
  console.log(`  текущий тик ${rpcPoolInfo.tickCurrent}, ликвидность ${rpcPoolInfo.liquidity.toString()}`);
  console.log(`  в пуле: ${ui(poolInfo.mintAmountA)} ${sym(poolInfo.mintA.address)} / ${ui(poolInfo.mintAmountB)} ${sym(poolInfo.mintB.address)}`);
  console.log(`  комиссия ${((s.ammConfig?.tradeFeeRate ?? 0) / 10_000).toFixed(2)}%, tickSpacing ${poolInfo.config.tickSpacing}`);
  if (s.position) {
    const inRange = rpcPoolInfo.tickCurrent >= s.position.tickLower && rpcPoolInfo.tickCurrent < s.position.tickUpper;
    console.log(`\nПозиция: NFT ${s.position.nftMint}`);
    console.log(`  тики [${s.position.tickLower}, ${s.position.tickUpper}] — ${inRange ? "✅ в диапазоне" : "⚠️ вне диапазона"}`);
  }
}

// ---------- запуск ----------

const [cmd, ...args] = process.argv.slice(2);
const commands: Record<string, (...a: string[]) => Promise<void>> = {
  tokens: cmdTokens,
  pool: cmdPool,
  liquidity: cmdLiquidity,
  swap: cmdSwap,
  info: cmdInfo,
};
if (!cmd || !commands[cmd]) {
  console.log("Использование: npx tsx scripts/week11.ts <tokens|pool|liquidity|swap|info>");
  process.exit(1);
}
commands[cmd](...args).catch((e) => {
  console.error("❌", e?.message ?? e);
  if (process.env.DEBUG) console.error(e?.stack);
  if (e?.logs) console.error(e.logs.join("\n"));
  process.exit(1);
});
