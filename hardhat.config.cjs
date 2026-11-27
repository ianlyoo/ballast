require("@nomicfoundation/hardhat-viem");
const FORK = process.env.FORK_URL || "https://testnet.hsk.xyz";
const FORK_CHAIN = Number(process.env.FORK_CHAIN || 133);
module.exports = {
  solidity: { version: "0.8.28", settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "cancun" } },
  networks: {
    hardhat: {
      chainId: FORK_CHAIN,
      throwOnTransactionFailures: false, // mine a reverting tx and return its hash, as a real chain does
      hardfork: "cancun",
      forking: { url: FORK, blockNumber: process.env.FORK_BLOCK ? Number(process.env.FORK_BLOCK) : undefined },
      chains: { 133: { hardforkHistory: { cancun: 0 } }, 177: { hardforkHistory: { cancun: 0 } } },
    },
  },
  mocha: { timeout: 600000 },
};
