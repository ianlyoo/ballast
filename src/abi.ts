// ABIs: the compiled contracts' from Hardhat artifacts, and the HSKSwap/ERC20 functions we call.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseAbi, toFunctionSelector, type Abi, type AbiFunction, type Hex } from 'viem';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
function artifact(path: string): { abi: Abi; bytecode: Hex } {
  const j = JSON.parse(readFileSync(join(root, 'artifacts', 'contracts', path), 'utf8'));
  return { abi: j.abi, bytecode: j.bytecode };
}
export const vaultArtifact = () => artifact('BallastVault.sol/BallastVault.json');
export const tokenArtifact = () => artifact('test/DemoToken.sol/DemoToken.json');

/// The vault functions this code base calls that a deployed vault's runtime code does not dispatch: each
/// external function's selector appears in the dispatcher as a PUSH4 (0x63) operand. Empty means the
/// deployment answers every call the desk, the keeper and the chat make.
export function missingVaultFunctions(code: Hex | undefined): string[] {
  const c = (code ?? '0x').toLowerCase();
  return (vaultArtifact().abi.filter((x) => x.type === 'function') as AbiFunction[])
    .filter((f) => !c.includes(`63${toFunctionSelector(f).slice(2)}`)).map((f) => f.name);
}

export const erc20Abi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function decimals() view returns (uint8)', 'function symbol() view returns (string)',
  'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)', 'function mint(address,uint256)',
  'function deposit() payable',
]);
export const poolAbi = parseAbi([
  'function token0() view returns (address)', 'function token1() view returns (address)', 'function fee() view returns (uint24)', 'function tickSpacing() view returns (int24)',
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16,uint16,uint16 observationCardinalityNext,uint8,bool)',
  'function observe(uint32[]) view returns (int56[],uint160[])', 'function increaseObservationCardinalityNext(uint16)',
]);
export const factoryAbi = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
export const npmAbi = parseAbi([
  'function createAndInitializePoolIfNecessary(address token0,address token1,uint24 fee,uint160 sqrtPriceX96) payable returns (address pool)',
  'struct MintParams { address token0; address token1; uint24 fee; int24 tickLower; int24 tickUpper; uint256 amount0Desired; uint256 amount1Desired; uint256 amount0Min; uint256 amount1Min; address recipient; uint256 deadline; }',
  'function mint(MintParams params) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)',
  'function positions(uint256) view returns (uint96,address,address,address,uint24,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256,uint256,uint128 tokensOwed0,uint128 tokensOwed1)',
  'struct CollectParams { uint256 tokenId; address recipient; uint128 amount0Max; uint128 amount1Max; }',
  'function collect(CollectParams params) payable returns (uint256 amount0,uint256 amount1)',
  'struct DecreaseLiquidityParams { uint256 tokenId; uint128 liquidity; uint256 amount0Min; uint256 amount1Min; uint256 deadline; }',
  'function decreaseLiquidity(DecreaseLiquidityParams params) payable returns (uint256 amount0,uint256 amount1)',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);
export const routerAbi = parseAbi([
  'struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }',
  'function exactInputSingle(ExactInputSingleParams params) payable returns (uint256 amountOut)',
]);
