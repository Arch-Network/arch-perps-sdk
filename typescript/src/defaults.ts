import type { NetworkRegistry } from "./internal/perps/registry.js";
export const MAINNET: NetworkRegistry = {
  "networkId": "mainnet",
  "tokens": [
    {
      "symbol": "USD",
      "decimals": 6,
      "mint": "b8586267326264db356ca4c92b61dee74b4510cb95488897191d18520b3b18a4"
    }
  ],
  "perps": {
    "programId": "e1779558aed6d7b386f2eec68d985042a058c8cbd7660081ed98f34d2c00e266",
    "exchange": "990e99f14585dd86e77370d39821a3eb66aaa9a296d8be75cfe873210c231be9",
    "collateralToken": "USD"
  },
  "nonceSponsor": "a52b0bc86dfff50605752aa56f913e3e1b11596bf05b0e176edf2633160d2418",
  "ataCreateIsIdempotent": false
};
export const TESTNET: NetworkRegistry = {
  "networkId": "testnet",
  "tokens": [
    {
      "symbol": "USD",
      "decimals": 6,
      "mint": "b777dde3980c8269fbab860d921deb2a155f9e423bc4686b5cf7c731d899073c"
    }
  ],
  "perps": {
    "programId": "ecf71b9295529af65c2b14f4820ab174c3812a49bbeda782f1ccecd5e2a13c9f",
    "exchange": "07334d22b87d61cbf6800f2d44fcce8a4d490275ec6da8e8435f0d56f876beee",
    "collateralToken": "USD"
  },
  "nonceSponsor": null,
  "ataCreateIsIdempotent": true
};
