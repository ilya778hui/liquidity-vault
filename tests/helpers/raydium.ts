// Общие помощники для тестов недель 12–13: читаем пул Raydium (локальная копия devnet-пула),
// считаем котировку через SDK и собираем remaining accounts.
import fs from "fs";
import path from "path";
import { Connection, PublicKey } from "@solana/web3.js";
import BN from "bn.js";
import {
  DEVNET_PROGRAM_ID,
  getPdaExBitmapAccount,
  PoolUtils,
  Raydium,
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

export async function loadSdk(conn: Connection) {
  return Raydium.load({ connection: conn, cluster: "devnet", disableFeatureCheck: true, disableLoadToken: true });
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
