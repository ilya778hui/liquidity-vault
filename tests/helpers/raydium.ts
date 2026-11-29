// Общие помощники для тестов недель 12–13: читаем пул Raydium (локальная копия devnet-пула),
// считаем котировку через SDK и собираем remaining accounts.
import fs from "fs";
import path from "path";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import {
  DEVNET_PROGRAM_ID,
  getPdaExBitmapAccount,
  getPdaPersonalPositionAddress,
  getPdaProtocolPositionAddress,
  getPdaTickArrayAddress,
  PoolUtils,
  Raydium,
  TickArrayUtil,
  TxVersion,
} from "@raydium-io/raydium-sdk-v2";

export const CLMM = DEVNET_PROGRAM_ID.CLMM_PROGRAM_ID;
export const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

// Фикс SDK: у пула без tick arrays getPoolInfoFromRpc падает на Object.values(undefined)
const origFetchTicks = PoolUtils.fetchMultiplePoolTickArrays.bind(PoolUtils);
PoolUtils.fetchMultiplePoolTickArrays = async (args) => {
  const res = await origFetchTicks(args);
  for (const p of args.poolKeys) res[p.id.toString()] ??= {};
  return res;
};

export type DevnetState = {
  tokenA: { mint: string; symbol: string; decimals: number };
  tokenB: { mint: string; symbol: string; decimals: number };
  ammConfig: { id: string; tickSpacing: number };
  pool: { id: string; mintA: string; mintB: string; vaultA: string; vaultB: string; observation: string };
};

export function loadDevnetState(): DevnetState | null {
  const file = path.join(process.cwd(), "devnet.json");
  if (!fs.existsSync(file)) return null;
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  return s.pool ? s : null;
}

/** Есть ли в текущей сети программа Raydium и наш пул (валидатор запущен с клонами). */
export async function raydiumAvailable(conn: Connection, s: DevnetState | null): Promise<boolean> {
  if (!s) return false;
  const [prog, pool] = await conn.getMultipleAccountsInfo([CLMM, new PublicKey(s.pool.id)]);
  return !!prog && !!pool;
}

export async function loadSdk(conn: Connection, owner?: Keypair) {
  return Raydium.load({ connection: conn, owner, cluster: "devnet", disableFeatureCheck: true, disableLoadToken: true });
}

export async function readPool(raydium: Raydium, poolId: string) {
  return raydium.clmm.getPoolInfoFromRpc(poolId);
}

/** Котировка swap: ожидаемый выход, минимум с учётом slippage и аккаунты для remaining_accounts. */
export async function quoteSwap(
  raydium: Raydium,
  poolId: string,
  inputMint: string,
  amountIn: BN,
  slippagePct: number,
) {
  const { poolInfo, poolKeys, computePoolInfo, tickData } = await readPool(raydium, poolId);
  const inputIsA = poolInfo.mintA.address === inputMint;
  const tokenOut = inputIsA ? poolInfo.mintB : poolInfo.mintA;
  const q = PoolUtils.computeAmountOutFormat({
    poolInfo: computePoolInfo,
    tickarrayBitmapExtension: computePoolInfo.exBitmapInfo,
    tickArrayCache: tickData[poolId],
    amountIn,
    tokenOut,
    slippage: slippagePct / 100,
    epochInfo: await raydium.fetchEpochInfo(),
    blockTimestamp: Math.floor(Date.now() / 1000),
  });
  const pool = new PublicKey(poolId);
  // порядок как в SDK Raydium: сначала bitmap extension, потом tick arrays
  const remaining = [getPdaExBitmapAccount(CLMM, pool).publicKey, ...q.remainingAccounts].map((pubkey) => ({
    pubkey,
    isWritable: true,
    isSigner: false,
  }));
  return {
    sdkRemaining: q.remainingAccounts as PublicKey[],
    expectedOut: q.amountOut.amount.raw as BN,
    minOut: q.minAmountOut.amount.raw as BN,
    remaining,
    accounts: {
      ammConfig: new PublicKey(poolKeys.config.id),
      poolState: pool,
      inputVault: new PublicKey(inputIsA ? poolKeys.vault.A : poolKeys.vault.B),
      outputVault: new PublicKey(inputIsA ? poolKeys.vault.B : poolKeys.vault.A),
      observationState: new PublicKey(computePoolInfo.observationId),
      inputVaultMint: new PublicKey(inputIsA ? poolInfo.mintA.address : poolInfo.mintB.address),
      outputVaultMint: new PublicKey(inputIsA ? poolInfo.mintB.address : poolInfo.mintA.address),
    },
    poolInfo,
    computePoolInfo,
  };
}

/** Сторонний трейдер меняет через пул напрямую (SDK) — так двигаем цену в тестах недели 13. */
export async function traderSwap(trader: Raydium, poolId: string, inputMint: string, amountIn: BN) {
  const q = await quoteSwap(trader, poolId, inputMint, amountIn, 5);
  const { poolInfo, poolKeys, computePoolInfo } = await readPool(trader, poolId);
  const { execute } = await trader.clmm.swap({
    poolInfo,
    poolKeys,
    inputMint,
    amountIn,
    amountOutMin: q.minOut,
    observationId: computePoolInfo.observationId,
    ownerInfo: { useSOLBalance: false },
    remainingAccounts: q.sdkRemaining,
    txVersion: TxVersion.LEGACY,
  });
  const { txId } = await execute({ sendAndConfirm: true });
  const conn = trader.connection;
  const bh = await conn.getLatestBlockhash("confirmed");
  await conn.confirmTransaction({ signature: txId, ...bh }, "confirmed");
  return q.expectedOut;
}

/** Все адреса Raydium для позиции с данным NFT и диапазоном. */
export function positionAddresses(poolId: string, nftMint: PublicKey, tickLower: number, tickUpper: number, tickSpacing: number) {
  const pool = new PublicKey(poolId);
  const tickArrayLowerStart = TickArrayUtil.getTickArrayStartIndex(tickLower, tickSpacing);
  const tickArrayUpperStart = TickArrayUtil.getTickArrayStartIndex(tickUpper, tickSpacing);
  return {
    tickArrayLowerStart,
    tickArrayUpperStart,
    tickArrayLower: getPdaTickArrayAddress(CLMM, pool, tickArrayLowerStart).publicKey,
    tickArrayUpper: getPdaTickArrayAddress(CLMM, pool, tickArrayUpperStart).publicKey,
    protocolPosition: getPdaProtocolPositionAddress(CLMM, pool, tickLower, tickUpper).publicKey,
    personalPosition: getPdaPersonalPositionAddress(CLMM, nftMint).publicKey,
  };
}
