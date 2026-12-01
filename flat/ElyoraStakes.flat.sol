// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

// ElyoraStakes, flattened into one file for Remix and explorer verification.
// Source: https://github.com/elyora-liquidity/elyora-hook (src/v4/V4.sol + src/ElyoraStakes.sol)
// Compiler: solc 0.8.24, optimizer on (200 runs), viaIR: true, EVM version: shanghai.
// In Remix, pick "ElyoraStakes" in the CONTRACT list (the other entries are small helper libraries).
// Updated contract: books the swap fee of one-coin deposits for stakers (fixes GHSA-h542-v2v4-r3fj and GHSA-fc2r-w97m-7x24). NOT DEPLOYED yet.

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


/// @title Elyora Stakes
/// @notice One vault for one token: deposit HYPE, the token, or both. The vault holds a single wide Uniswap v4 position
///         in the token / HYPE pool (a plain pool without a hook) for everyone who deposited, and tracks each depositor's
///         share as liquidity. You earn:
///           1. the pool's trading fees on your share (in HYPE and the token), minus the protocol fee, and
///           2. HYPE rewards that anyone can add, streamed over 7 days.
///         Claim any time. Withdraw any time, as both coins or as one. No lock-up, no deposit or withdrawal fee.
/// @dev    Safety rules, enforced by the code:
///         - Only you can withdraw or claim your position. No owner, admin, pause, upgrade or rescue function exists.
///         - The protocol fee is booked separately when fees are collected and can only be sent to FEE_TO.
///           It is at most 4% of the trading fees, and only FEE_TO can lower it, never raise it.
///         - FEE_TO can raise the beta deposit cap, never lower it. Neither power touches deposits or rewards.
///         - Every deposit and withdrawal takes a minimum from the caller, so a moved price cannot fill it badly.
contract ElyoraStakes {
    using BalanceDeltaLibrary for BalanceDelta;
    using PoolIdLib for PoolKey;

    // ---------------- constants ----------------
    IPoolManager public constant POOL_MANAGER = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1); // Elysium
    /// @notice The only address protocol fees can go to: the ELYORA creator wallet.
    address public constant FEE_TO = 0x710E3b690eBc703A166e4754783C49937F4F4121;
    uint256 public constant MAX_FEE_BPS = 400; // 4% of trading fees, and never more
    uint256 public constant DURATION = 7 days;
    uint256 private constant P = 1e36;
    uint256 private constant Q96 = 2 ** 96;

    // ---------------- the pool (fixed at deployment) ----------------
    address public immutable token;  // currency1; currency0 is native HYPE
    uint24 public immutable poolFee;
    int24 public immutable tickSpacing;
    int24 public immutable tickLower;
    int24 public immutable tickUpper;
    uint160 public immutable sqrtLower; // sqrt price at tickLower, Q64.96
    uint160 public immutable sqrtUpper; // sqrt price at tickUpper, Q64.96
    bytes32 public immutable poolId;
    /// @notice The pool whose live price is used to create this vault's pool (the Montra ELYORA pool). Same currencies.
    bytes32 public immutable priceSourcePoolId;

    // ---------------- positions ----------------
    uint256 public totalLiquidity;
    mapping(address => uint256) public liquidityOf;
    /// @notice Beta limit on total liquidity. FEE_TO can only raise it.
    uint256 public cap;
    /// @notice Protocol fee in basis points of the trading fees collected. FEE_TO can only lower it.
    uint256 public feeBps = MAX_FEE_BPS;

    // ---------------- trading fees ----------------
    uint256 public accFee0; // HYPE per unit of liquidity, scaled by P
    uint256 public accFee1; // token per unit of liquidity, scaled by P
    mapping(address => uint256) private debt0;
    mapping(address => uint256) private debt1;
    mapping(address => uint256) public owed0; // HYPE ready to claim (fees + stream)
    mapping(address => uint256) public owed1; // token ready to claim
    uint256 public protocolOwed0;
    uint256 public protocolOwed1;

    // ---------------- HYPE reward stream ----------------
    uint256 public rewardRate;
    uint256 public periodFinish;
    uint256 public lastUpdate;
    uint256 public rewardPerLiqStored;
    mapping(address => uint256) private paidPerLiq;

    uint256 private locked; // 2 = inside a call

    // ---------------- events / errors ----------------
    event Deposited(address indexed user, uint256 liquidity, uint256 used0, uint256 used1);
    event Withdrawn(address indexed user, uint256 liquidity, uint256 out0, uint256 out1);
    event Claimed(address indexed user, uint256 hype, uint256 token);
    event FeesCollected(uint256 fee0, uint256 fee1, uint256 protocol0, uint256 protocol1);
    event ProtocolFeesClaimed(uint256 hype, uint256 token);
    event RewardAdded(address indexed from, uint256 amount, uint256 rewardRate, uint256 periodFinish);
    event FeeLowered(uint256 feeBps);
    event CapRaised(uint256 cap);
    event PoolCreated(bytes32 indexed poolId, uint160 sqrtPriceX96);

    error Reentrancy();
    error NotPoolManager();
    error NotFeeTo();
    error ZeroAmount();
    error NoPoolLiquidity();
    error Slippage();
    error CapReached();
    error NotEnough();
    error TransferFailed();
    error OnlyLower();
    error OnlyHigher();

    modifier nonReentrant() {
        if (locked == 2) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    constructor(address token_, uint24 fee_, int24 tickSpacing_, int24 tickLower_, int24 tickUpper_,
        uint160 sqrtLower_, uint160 sqrtUpper_, uint256 cap_, bytes32 priceSourcePoolId_)
    {
        require(token_ != address(0) && tickLower_ < tickUpper_ && sqrtLower_ < sqrtUpper_, "config");
        token = token_;
        poolFee = fee_;
        tickSpacing = tickSpacing_;
        tickLower = tickLower_;
        tickUpper = tickUpper_;
        sqrtLower = sqrtLower_;
        sqrtUpper = sqrtUpper_;
        cap = cap_;
        poolId = _key().toId();
        priceSourcePoolId = priceSourcePoolId_;
    }

    receive() external payable {} // HYPE from the PoolManager (takes) only; rewards go through addRewards

    // =====================================================================
    // user actions
    // =====================================================================

    /// @notice Deposit HYPE only. Part of it is swapped for the token in the pool, the rest is added with it.
    /// @param minLiquidity smallest position you accept (protects against a moved price)
    function depositHype(uint256 minLiquidity) external payable nonReentrant returns (uint256 liquidity) {
        if (msg.value == 0) revert ZeroAmount();
        liquidity = abi.decode(POOL_MANAGER.unlock(abi.encode(uint8(1), msg.sender, msg.value, uint256(0), minLiquidity)), (uint256));
    }

    /// @notice Deposit the token only. Approve this vault first.
    function depositToken(uint256 amount, uint256 minLiquidity) external nonReentrant returns (uint256 liquidity) {
        if (amount == 0) revert ZeroAmount();
        _pull(msg.sender, amount);
        liquidity = abi.decode(POOL_MANAGER.unlock(abi.encode(uint8(2), msg.sender, uint256(0), amount, minLiquidity)), (uint256));
    }

    /// @notice Deposit both: send HYPE as value and approve the token. What the range does not need is refunded.
    /// @dev If the pool does not exist yet, it is created first at the live price of the price-source pool, in this
    ///      same transaction, so the first deposit goes in at the market price.
    function depositBoth(uint256 tokenAmount, uint256 minLiquidity) external payable nonReentrant returns (uint256 liquidity) {
        if (msg.value == 0 || tokenAmount == 0) revert ZeroAmount();
        if (_sqrtPrice() == 0) _createPoolAtMarket();
        _pull(msg.sender, tokenAmount);
        liquidity = abi.decode(POOL_MANAGER.unlock(abi.encode(uint8(3), msg.sender, msg.value, tokenAmount, minLiquidity)), (uint256));
    }

    /// @notice Withdraw liquidity and everything you have earned.
    /// @param mode 0 = both coins, 1 = all as HYPE, 2 = all as the token
    /// @param min0 smallest HYPE you accept, min1 smallest token amount you accept (from the position itself)
    function withdraw(uint256 liquidity, uint8 mode, uint256 min0, uint256 min1) external nonReentrant {
        if (liquidity == 0) revert ZeroAmount();
        if (liquidity > liquidityOf[msg.sender]) revert NotEnough();
        POOL_MANAGER.unlock(abi.encode(uint8(4), msg.sender, liquidity, uint256(mode), _pack(min0, min1)));
    }

    /// @notice Claim your trading fees (HYPE and token) and HYPE rewards. Your position stays.
    function claim() external nonReentrant {
        POOL_MANAGER.unlock(abi.encode(uint8(5), msg.sender, uint256(0), uint256(0), uint256(0)));
    }

    // =====================================================================
    // rewards and protocol
    // =====================================================================

    /// @notice Add HYPE rewards for everyone staked. Spread over the next 7 days with what was left.
    function addRewards() external payable nonReentrant {
        if (msg.value == 0) revert ZeroAmount();
        _updateStream();
        uint256 left = block.timestamp < periodFinish ? (periodFinish - block.timestamp) * rewardRate : 0;
        rewardRate = (msg.value + left) / DURATION;
        if (rewardRate == 0) revert ZeroAmount();
        lastUpdate = block.timestamp;
        periodFinish = block.timestamp + DURATION;
        emit RewardAdded(msg.sender, msg.value, rewardRate, periodFinish);
    }

    /// @notice Send the booked protocol fees to FEE_TO. Anyone can call it; the money only ever goes to FEE_TO.
    function claimProtocolFees() external nonReentrant {
        uint256 a0 = protocolOwed0;
        uint256 a1 = protocolOwed1;
        protocolOwed0 = 0;
        protocolOwed1 = 0;
        _sendNative(FEE_TO, a0);
        _sendToken(FEE_TO, a1);
        emit ProtocolFeesClaimed(a0, a1);
    }

    function lowerFee(uint256 newFeeBps) external {
        if (msg.sender != FEE_TO) revert NotFeeTo();
        if (newFeeBps >= feeBps) revert OnlyLower();
        feeBps = newFeeBps;
        emit FeeLowered(newFeeBps);
    }

    function raiseCap(uint256 newCap) external {
        if (msg.sender != FEE_TO) revert NotFeeTo();
        if (newCap <= cap) revert OnlyHigher();
        cap = newCap;
        emit CapRaised(newCap);
    }

    // =====================================================================
    // inside the PoolManager lock
    // =====================================================================

    struct Op {
        uint8 kind;
        address user;
        uint256 a;
        uint256 b;
        uint256 c;
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(POOL_MANAGER)) revert NotPoolManager();
        Op memory op;
        (op.kind, op.user, op.a, op.b, op.c) = abi.decode(data, (uint8, address, uint256, uint256, uint256));
        PoolKey memory key = _key();

        // 1. bring everyone's fees and rewards up to date before any position changes
        _collectFees(key);
        _updateStream();
        _accrue(op.user);

        uint256 result;
        if (op.kind <= 3) result = _deposit(key, op);
        else if (op.kind == 4) _withdraw(key, op);
        // kind 5: claim only

        // 2. pay out what the user has earned (claim, and with every withdrawal)
        if (op.kind >= 4) _payOwed(op.user);
        _syncDebt(op.user);
        return abi.encode(result);
    }

    function _deposit(PoolKey memory key, Op memory op) internal returns (uint256 liquidity) {
        uint256 have0 = op.a; // HYPE in
        uint256 have1 = op.b; // token in
        if (op.kind == 1 || op.kind == 2) {
            if (_poolLiquidity() == 0) revert NoPoolLiquidity();
            bool zeroForOne = op.kind == 1;
            (uint256 paid, uint256 out) = _swap(key, zeroForOne, _swapPart(zeroForOne ? have0 : have1, zeroForOne));
            if (zeroForOne) { have0 -= paid; have1 += out; } else { have1 -= paid; have0 += out; }
            // The swap just paid the pool fee to this vault's position. Book it for the stakers and FEE_TO now:
            // otherwise the modifyLiquidity below would return it inside the caller delta (v4 adds accrued fees to it)
            // and it would come back to the depositor as a refund. (HEY Research Lab, GHSA-h542-v2v4-r3fj)
            _collectFees(key);
            // credit the depositor's existing stake with its share of that fee before its new liquidity counts
            // (ngominhtam1998, GHSA-fc2r-w97m-7x24)
            _accrue(op.user);
        }
        // largest liquidity both sides can pay for at the current price, with a small margin for rounding
        liquidity = (_liquidityFor(have0, have1) * 9_999) / 10_000;
        if (liquidity == 0 || liquidity < op.c) revert Slippage();
        if (totalLiquidity + liquidity > cap) revert CapReached();
        (BalanceDelta d,) = POOL_MANAGER.modifyLiquidity(key,
            ModifyLiquidityParams({tickLower: tickLower, tickUpper: tickUpper, liquidityDelta: int256(liquidity), salt: bytes32(0)}), "");
        uint256 used0 = _neg(d.amount0());
        uint256 used1 = _neg(d.amount1());
        _pay(address(0), used0);
        _pay(token, used1);
        liquidityOf[op.user] += liquidity;
        totalLiquidity += liquidity;
        // refund what was not used
        _sendNative(op.user, have0 - used0);
        _sendToken(op.user, have1 - used1);
        emit Deposited(op.user, liquidity, used0, used1);
    }

    function _withdraw(PoolKey memory key, Op memory op) internal {
        uint256 liquidity = op.a;
        liquidityOf[op.user] -= liquidity;
        totalLiquidity -= liquidity;
        (BalanceDelta d,) = POOL_MANAGER.modifyLiquidity(key,
            ModifyLiquidityParams({tickLower: tickLower, tickUpper: tickUpper, liquidityDelta: -int256(liquidity), salt: bytes32(0)}), "");
        uint256 out0 = _pos(d.amount0());
        uint256 out1 = _pos(d.amount1());
        _take(address(0), out0);
        _take(token, out1);
        // one coin: swap the other side. Only what the pool actually took is swapped; any rest is paid out as it is
        // (for example when this is the last liquidity in the pool and there is nobody left to trade with)
        // and no swap at all into an empty pool: it would push the price to an extreme for the next depositor
        if (_poolLiquidity() == 0) {
            // both coins are paid out as they are
        } else if (op.b == 1 && out1 > 0) {
            (uint256 paid, uint256 got) = _swap(key, false, out1);
            out0 += got; out1 -= paid;
        } else if (op.b == 2 && out0 > 0) {
            (uint256 paid, uint256 got) = _swap(key, true, out0);
            out1 += got; out0 -= paid;
        }
        (uint256 min0, uint256 min1) = _unpack(op.c);
        if (out0 < min0 || out1 < min1) revert Slippage();
        _sendNative(op.user, out0);
        _sendToken(op.user, out1);
        emit Withdrawn(op.user, liquidity, out0, out1);
    }

    /// @dev Collect the position's trading fees (a zero-liquidity modify) and book them: protocol part and per-liquidity part.
    function _collectFees(PoolKey memory key) internal {
        if (totalLiquidity == 0) return;
        (BalanceDelta d,) = POOL_MANAGER.modifyLiquidity(key,
            ModifyLiquidityParams({tickLower: tickLower, tickUpper: tickUpper, liquidityDelta: 0, salt: bytes32(0)}), "");
        uint256 f0 = _pos(d.amount0());
        uint256 f1 = _pos(d.amount1());
        if (f0 == 0 && f1 == 0) return;
        _take(address(0), f0);
        _take(token, f1);
        uint256 p0 = (f0 * feeBps) / 10_000;
        uint256 p1 = (f1 * feeBps) / 10_000;
        protocolOwed0 += p0;
        protocolOwed1 += p1;
        accFee0 += ((f0 - p0) * P) / totalLiquidity;
        accFee1 += ((f1 - p1) * P) / totalLiquidity;
        emit FeesCollected(f0, f1, p0, p1);
    }

    // ---------------- reward accounting ----------------

    function _updateStream() internal {
        if (totalLiquidity == 0) {
            // nobody earns while nothing is staked: the stream pauses and what was left restarts from now
            uint256 remaining = periodFinish > lastUpdate ? periodFinish - lastUpdate : 0;
            if (remaining > 0) periodFinish = block.timestamp + remaining;
            lastUpdate = block.timestamp;
        } else {
            rewardPerLiqStored = rewardPerLiquidity();
            lastUpdate = block.timestamp < periodFinish ? block.timestamp : periodFinish;
        }
    }

    function rewardPerLiquidity() public view returns (uint256) {
        if (totalLiquidity == 0) return rewardPerLiqStored;
        uint256 t = block.timestamp < periodFinish ? block.timestamp : periodFinish;
        if (t <= lastUpdate) return rewardPerLiqStored;
        return rewardPerLiqStored + ((t - lastUpdate) * rewardRate * P) / totalLiquidity;
    }

    /// @dev Move everything the user has earned since the last update into owed0 / owed1.
    function _accrue(address user) internal {
        uint256 l = liquidityOf[user];
        if (l > 0) {
            owed0[user] += (l * (accFee0 - debt0[user])) / P + (l * (rewardPerLiqStored - paidPerLiq[user])) / P;
            owed1[user] += (l * (accFee1 - debt1[user])) / P;
        }
        _syncDebt(user);
    }

    function _syncDebt(address user) internal {
        debt0[user] = accFee0;
        debt1[user] = accFee1;
        paidPerLiq[user] = rewardPerLiqStored;
    }

    function _payOwed(address user) internal {
        uint256 a0 = owed0[user];
        uint256 a1 = owed1[user];
        if (a0 == 0 && a1 == 0) return;
        owed0[user] = 0;
        owed1[user] = 0;
        _sendNative(user, a0);
        _sendToken(user, a1);
        emit Claimed(user, a0, a1);
    }

    // ---------------- views for the app ----------------

    /// @notice Earned and not claimed yet, without the fees still sitting in the pool (those are added on the next action).
    function pending(address user) external view returns (uint256 hype, uint256 tokenAmount) {
        uint256 l = liquidityOf[user];
        hype = owed0[user] + (l * (accFee0 - debt0[user])) / P + (l * (rewardPerLiquidity() - paidPerLiq[user])) / P;
        tokenAmount = owed1[user] + (l * (accFee1 - debt1[user])) / P;
    }

    function poolKey() external view returns (PoolKey memory) {
        return _key();
    }

    // =====================================================================
    // pool helpers
    // =====================================================================

    function _key() internal view returns (PoolKey memory) {
        return PoolKey({currency0: address(0), currency1: token, fee: poolFee, tickSpacing: tickSpacing, hooks: address(0)});
    }

    /// @return paid what the pool actually took (less than amountIn if it ran out of liquidity), out what it gave
    function _swap(PoolKey memory key, bool zeroForOne, uint256 amountIn) internal returns (uint256 paid, uint256 out) {
        if (amountIn == 0) return (0, 0);
        BalanceDelta d = POOL_MANAGER.swap(key, SwapParams({zeroForOne: zeroForOne, amountSpecified: -int256(amountIn),
            sqrtPriceLimitX96: zeroForOne ? V4Constants.MIN_SQRT_PRICE + 1 : V4Constants.MAX_SQRT_PRICE - 1}), "");
        if (zeroForOne) { paid = _neg(d.amount0()); out = _pos(d.amount1()); _pay(address(0), paid); _take(token, out); }
        else { paid = _neg(d.amount1()); out = _pos(d.amount0()); _pay(token, paid); _take(address(0), out); }
    }

    /// @dev How much of a one-coin deposit to swap so the rest fits the range: from the range's value split at the
    ///      current price and the pool fee. Price impact is not modelled; what does not fit is refunded.
    function _swapPart(uint256 amount, bool zeroForOne) internal view returns (uint256) {
        uint256 sp = _sqrtPrice();
        if (sp <= sqrtLower) return zeroForOne ? 0 : amount;      // range holds only HYPE
        if (sp >= sqrtUpper) return zeroForOne ? amount : 0;      // range holds only the token
        uint256 L = 2 ** 64;
        uint256 x = FullMath.mulDiv(FullMath.mulDiv(L, sqrtUpper - sp, sqrtUpper), Q96, sp); // HYPE per L
        uint256 y = FullMath.mulDiv(L, sp - sqrtLower, Q96);                                  // token per L
        uint256 yIn0 = FullMath.mulDiv(FullMath.mulDiv(y, Q96, sp), Q96, sp);               // token value in HYPE
        uint256 f1 = (yIn0 * 1e18) / (x + yIn0);   // share of value in the token
        uint256 share = zeroForOne ? f1 : 1e18 - f1;
        uint256 fee = uint256(poolFee) * 1e12;      // pips to 1e18
        // swap s of A, get s * (1 - fee) worth: s = share * A / (1 - fee + share * fee)
        return FullMath.mulDiv(amount, share, 1e18 - fee + (share * fee) / 1e18);
    }

    function _liquidityFor(uint256 a0, uint256 a1) internal view returns (uint256) {
        uint256 sp = _sqrtPrice();
        if (sp <= sqrtLower) return FullMath.mulDiv(FullMath.mulDiv(a0, sqrtLower, Q96), sqrtUpper, sqrtUpper - sqrtLower);
        if (sp >= sqrtUpper) return FullMath.mulDiv(a1, Q96, sqrtUpper - sqrtLower);
        uint256 l0 = FullMath.mulDiv(FullMath.mulDiv(a0, sp, Q96), sqrtUpper, sqrtUpper - sp);
        uint256 l1 = FullMath.mulDiv(a1, Q96, sp - sqrtLower);
        return l0 < l1 ? l0 : l1;
    }

    function _sqrtPrice() internal view returns (uint160) {
        return _sqrtPriceOf(poolId);
    }

    function _sqrtPriceOf(bytes32 id) internal view returns (uint160) {
        return uint160(uint256(POOL_MANAGER.extsload(keccak256(abi.encode(id, V4Constants.POOLS_SLOT)))));
    }

    function _createPoolAtMarket() internal {
        uint160 market = _sqrtPriceOf(priceSourcePoolId);
        if (market == 0) revert NoPoolLiquidity();
        POOL_MANAGER.initialize(_key(), market);
        emit PoolCreated(poolId, market);
    }

    function _poolLiquidity() internal view returns (uint128) {
        // Pool.State: slot0, feeGrowthGlobal0X128, feeGrowthGlobal1X128, liquidity
        bytes32 base = keccak256(abi.encode(poolId, V4Constants.POOLS_SLOT));
        return uint128(uint256(POOL_MANAGER.extsload(bytes32(uint256(base) + 3))));
    }

    /// @dev Pay the PoolManager what this contract owes it in the current lock.
    function _pay(address currency, uint256 amount) internal {
        if (amount == 0) return;
        if (currency == address(0)) {
            POOL_MANAGER.settle{value: amount}();
        } else {
            POOL_MANAGER.sync(currency);
            if (!IERC20Min(currency).transfer(address(POOL_MANAGER), amount)) revert TransferFailed();
            POOL_MANAGER.settle();
        }
    }

    function _take(address currency, uint256 amount) internal {
        if (amount > 0) POOL_MANAGER.take(currency, address(this), amount);
    }

    function _pull(address from, uint256 amount) internal {
        if (!IERC20Min(token).transferFrom(from, address(this), amount)) revert TransferFailed();
    }

    function _sendNative(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    function _sendToken(address to, uint256 amount) internal {
        if (amount > 0 && !IERC20Min(token).transfer(to, amount)) revert TransferFailed();
    }

    function _pos(int128 a) internal pure returns (uint256) {
        return a > 0 ? uint256(uint128(a)) : 0;
    }

    function _neg(int128 a) internal pure returns (uint256) {
        return a < 0 ? uint256(uint128(-a)) : 0;
    }

    function _pack(uint256 a, uint256 b) internal pure returns (uint256) {
        require(a <= type(uint128).max && b <= type(uint128).max, "min");
        return (a << 128) | b;
    }

    function _unpack(uint256 v) internal pure returns (uint256, uint256) {
        return (v >> 128, v & type(uint128).max);
    }
}
