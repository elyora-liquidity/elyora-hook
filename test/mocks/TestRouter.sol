// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {PoolKey, SwapParams, ModifyLiquidityParams, BalanceDelta, BalanceDeltaLibrary, IPoolManager, IERC20Min, V4Constants}
    from "../../src/v4/V4.sol";

/// @dev Test-only router for simulations: swaps to a price limit and plain liquidity adds through the v4 PoolManager.
///      Adapted from the helper in HEY Research Lab's report (GHSA-h542-v2v4-r3fj).
contract TestRouter {
    using BalanceDeltaLibrary for BalanceDelta;
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);

    receive() external payable {}

    function swapTo(PoolKey memory key, bool zeroForOne, uint160 limit) external payable {
        PM.unlock(abi.encode(uint8(2), key, zeroForOne, uint256(limit), int24(0), int24(0), int256(0)));
    }

    function addLiquidity(PoolKey memory key, int24 tl, int24 tu, int256 liq) external payable {
        PM.unlock(abi.encode(uint8(1), key, false, uint256(0), tl, tu, liq));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(PM));
        (uint8 op, PoolKey memory key, bool z, uint256 lim, int24 tl, int24 tu, int256 liq) =
            abi.decode(data, (uint8, PoolKey, bool, uint256, int24, int24, int256));
        BalanceDelta d;
        if (op == 2) {
            d = PM.swap(key, SwapParams({zeroForOne: z, amountSpecified: -int256(1e30), sqrtPriceLimitX96: uint160(lim)}), "");
        } else {
            (d,) = PM.modifyLiquidity(key, ModifyLiquidityParams({tickLower: tl, tickUpper: tu, liquidityDelta: liq, salt: bytes32(0)}), "");
        }
        _resolve(key.currency0, d.amount0());
        _resolve(key.currency1, d.amount1());
        return "";
    }

    function _resolve(address c, int128 a) internal {
        if (a < 0) {
            uint256 n = uint256(uint128(-a));
            if (c == address(0)) PM.settle{value: n}();
            else { PM.sync(c); IERC20Min(c).transfer(address(PM), n); PM.settle(); }
        } else if (a > 0) {
            PM.take(c, address(this), uint256(uint128(a)));
        }
    }
}
