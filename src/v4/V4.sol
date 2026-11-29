// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// The small part of Uniswap v4-core that the Elyora hook uses, written out so the repository builds with plain solc.
// Layouts and selectors match v4-core (https://github.com/Uniswap/v4-core).

struct PoolKey {
    address currency0; // address(0) = native HYPE
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

struct ModifyLiquidityParams {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

/// @dev v4 packs two int128 amounts into one int256: amount0 in the upper 128 bits, amount1 in the lower.
type BalanceDelta is int256;

library BalanceDeltaLibrary {
    function amount0(BalanceDelta d) internal pure returns (int128 a) {
        assembly ("memory-safe") { a := sar(128, d) }
    }
    function amount1(BalanceDelta d) internal pure returns (int128 a) {
        assembly ("memory-safe") { a := signextend(15, d) }
    }
}

interface IPoolManager {
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24 tick);
    function unlock(bytes calldata data) external returns (bytes memory);
    function modifyLiquidity(PoolKey memory key, ModifyLiquidityParams memory params, bytes calldata hookData)
        external
        returns (BalanceDelta callerDelta, BalanceDelta feesAccrued);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData)
        external
        returns (BalanceDelta swapDelta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32 value);
}

interface IERC20Min {
    function transferFrom(address, address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
}

library PoolIdLib {
    function toId(PoolKey memory key) internal pure returns (bytes32 id) {
        assembly ("memory-safe") { id := keccak256(key, 0xa0) }
    }
}

library V4Constants {
    // LPFeeLibrary
    uint24 internal constant DYNAMIC_FEE_FLAG = 0x800000;
    uint24 internal constant OVERRIDE_FEE_FLAG = 0x400000;
    // StateLibrary: PoolManager keeps `mapping(PoolId => Pool.State) _pools` at slot 6; slot0 is the first word of Pool.State
    bytes32 internal constant POOLS_SLOT = bytes32(uint256(6));
    // TickMath
    int24 internal constant MIN_TICK = -887272;
    int24 internal constant MAX_TICK = 887272;
    uint160 internal constant MIN_SQRT_PRICE = 4295128739;
    uint160 internal constant MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342;
}

/// @dev Full-precision a * b / c (512-bit intermediate), rounding down. Standard algorithm (Remco Bloemen, MIT).
library FullMath {
    function mulDiv(uint256 a, uint256 b, uint256 denominator) internal pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly ("memory-safe") {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            require(denominator > prod1, "mulDiv");
            if (prod1 == 0) {
                assembly ("memory-safe") { result := div(prod0, denominator) }
                return result;
            }
            uint256 remainder;
            assembly ("memory-safe") {
                remainder := mulmod(a, b, denominator)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = denominator & (0 - denominator);
            assembly ("memory-safe") {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inv = (3 * denominator) ^ 2;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            inv *= 2 - denominator * inv;
            result = prod0 * inv;
        }
    }
}
