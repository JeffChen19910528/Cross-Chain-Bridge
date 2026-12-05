// Hardhat is only used to compile and to run the two local nodes
// (see the "node:a" / "node:b" npm scripts for ports and chain ids).
export default {
  solidity: {
    version: "0.8.28",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "cancun",
    },
  },
};
