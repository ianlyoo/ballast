// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {IHSKSwapPool, IHSKSwapPositionManager, IHSKSwapRouter} from "./interfaces/IHSKSwap.sol";

/// @title BallastVault
/// @notice Holds one owner's funds for one HSKSwap V3 pool. An agent key may quote concentrated liquidity,
/// make a bounded inventory trade toward the exchange price, pull its liquidity and sell to the base asset,
/// but only inside the owner's mandate. The agent can never withdraw. Once the pool's TWAP leaves the
/// owner's stop band, anyone may call the stop-out, so it does not depend on the agent being online.
/// Every exit leaves the vault stopped: nothing reopens until the owner resumes.
contract BallastVault is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Mandate {
        uint128 maxAmount0; // most token0 the agent may put into one position
        uint128 maxAmount1; // most token1 the agent may put into one position
        uint128 maxSwapIn0; // most token0 the agent may sell in one rebalance
        uint128 maxSwapIn1; // most token1 the agent may sell in one rebalance
        int24 minWidth; // narrowest range, in ticks (tickUpper - tickLower)
        int24 maxWidth; // widest range, in ticks
        int24 maxSpotTwapGap; // the agent acts only if |spot - TWAP| <= this (manipulation guard)
        int24 maxSwapMove; // a swap may not push the price further than this from the TWAP
        int24 stopLower; // stop band on the TWAP tick: below it anyone may stop the vault out
        int24 stopUpper; // ... and above it
        uint32 minInterval; // seconds between agent rebalances (trade frequency cap)
        uint32 twapWindow; // seconds of TWAP used by every check
    }

    struct RebalanceParams {
        bool closeCurrent; // close the current position first (fees and principal come back)
        uint256 swapAmountIn; // 0 = no swap
        bool zeroForOne; // swap direction
        int24 swapLimitTick; // the swap stops at this tick (the fair price); bounded by maxSwapMove
        uint256 swapMinOut;
        bool mintNew; // open a new position after the swap
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        bytes32 noteHash; // keccak256 of the agent's decision note (facts + reasoning), kept off chain
    }

    IHSKSwapPool public immutable pool;
    IHSKSwapPositionManager public immutable positionManager;
    IHSKSwapRouter public immutable router;
    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;
    int24 public immutable tickSpacing;
    bool public immutable baseIsToken0; // the asset the vault exits into (the stablecoin)
    address public immutable owner;

    address public agent;
    Mandate public mandate;
    uint256 public tokenId; // current position, 0 if none
    uint64 public lastRebalance;
    bool public paused; // owner's kill switch: the agent can do nothing
    bool public stopped; // set when liquidity is pulled to exit; only the owner resumes
    uint32 public stopCount; // how many times the vault has become stopped; a resume names the stop it lifts

    uint256 public feesEarned0;
    uint256 public feesEarned1;

    /// The owner's capital flows per pool token, so a benchmark can net them (plain transfers in are not counted).
    uint256 public deposited0;
    uint256 public deposited1;
    uint256 public withdrawn0;
    uint256 public withdrawn1;

    event AgentSet(address agent);
    event MandateSet(Mandate mandate);
    event Paused(bool paused);
    event Resumed();
    event Decision(bytes32 indexed noteHash);
    event PositionOpened(uint256 indexed tokenId, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 amount0, uint256 amount1);
    event PositionClosed(uint256 indexed tokenId, uint256 principal0, uint256 principal1, uint256 fees0, uint256 fees1);
    event Swapped(bool zeroForOne, uint256 amountIn, uint256 amountOut, int24 limitTick);
    event StoppedOut(address indexed caller, int24 twapTick, bool byBand, bytes32 noteHash);
    event Pulled(address indexed caller, bytes32 noteHash);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event Deposited(address indexed token, uint256 amount);

    error NotOwner();
    error NotAgent();
    error IsPaused();
    error IsStopped();
    error TooSoon();
    error PriceManipulated(int24 spot, int24 twap);
    error SwapTooLarge();
    error SwapMoveTooFar(int24 limitTick, int24 twap);
    error BadRange();
    error OutsideStopBand();
    error AmountTooLarge();
    error InsideStopBand(int24 twap);
    error BadMandate();
    error PositionOpen();
    error NothingToSell();
    error NotStopped();
    error NotPoolToken();
    error StaleStop(uint32 current);
    error PositionChanged(uint256 current);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// the agent, while not paused (exit steps stay allowed after a stop)
    modifier onlyAgent() {
        if (msg.sender != agent) revert NotAgent();
        if (paused) revert IsPaused();
        _;
    }

    /// the agent, while not paused and not stopped (anything that quotes or trades for inventory)
    modifier onlyActiveAgent() {
        if (msg.sender != agent) revert NotAgent();
        if (paused) revert IsPaused();
        if (stopped) revert IsStopped();
        _;
    }

    constructor(
        IHSKSwapPool pool_,
        IHSKSwapPositionManager positionManager_,
        IHSKSwapRouter router_,
        bool baseIsToken0_,
        address agent_,
        Mandate memory mandate_
    ) {
        pool = pool_;
        positionManager = positionManager_;
        router = router_;
        token0 = pool_.token0();
        token1 = pool_.token1();
        fee = pool_.fee();
        tickSpacing = pool_.tickSpacing();
        baseIsToken0 = baseIsToken0_;
        owner = msg.sender;
        agent = agent_;
        _setMandate(mandate_);
        emit AgentSet(agent_);
    }

    // ------------------------------------------------------------------ owner

    function setAgent(address agent_) external onlyOwner {
        agent = agent_;
        emit AgentSet(agent_);
    }

    function setMandate(Mandate calldata mandate_) external onlyOwner {
        _setMandate(mandate_);
    }

    /// Only the stop band, so a band change can never write back other limits that changed meanwhile.
    function setStopBand(int24 stopLower, int24 stopUpper) external onlyOwner {
        Mandate memory m = mandate;
        (m.stopLower, m.stopUpper) = (stopLower, stopUpper);
        _setMandate(m);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit Paused(paused_);
    }

    /// Lifts exactly the stop the owner saw: if the vault has stopped again since, it reverts.
    function resume(uint32 expectedStopCount) external onlyOwner {
        if (stopCount != expectedStopCount) revert StaleStop(stopCount);
        stopped = false;
        emit Resumed();
    }

    /// The owner may close the position at any time, whatever the mandate says: the one it names, so a close
    /// confirmed against one position never closes another the agent opened since.
    function ownerClose(uint256 expectedTokenId) external onlyOwner nonReentrant {
        if (tokenId != expectedTokenId) revert PositionChanged(tokenId);
        _closePosition();
    }

    /// The owner funds the vault with a pool token; the amount is counted as capital in.
    function deposit(address token, uint256 amount) external onlyOwner nonReentrant {
        if (token == token0) deposited0 += amount;
        else if (token == token1) deposited1 += amount;
        else revert NotPoolToken();
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(token, amount);
    }

    /// Any token, to any address, at any time; pool tokens are counted as capital out.
    function withdraw(address token, address to, uint256 amount) external onlyOwner nonReentrant {
        if (token == token0) withdrawn0 += amount;
        else if (token == token1) withdrawn1 += amount;
        IERC20(token).safeTransfer(to, amount);
        emit Withdrawn(token, to, amount);
    }

    // ------------------------------------------------------------------ agent

    /// Record a decision that needed no trade (a "hold"), so every decision has an on-chain receipt.
    function logDecision(bytes32 noteHash) external onlyActiveAgent {
        emit Decision(noteHash);
    }

    /// One agent move: optionally close the position, optionally make an inventory trade toward the
    /// exchange price, optionally re-open.
    function rebalance(RebalanceParams calldata p) external onlyActiveAgent nonReentrant {
        Mandate memory m = mandate;
        if (block.timestamp < uint256(lastRebalance) + m.minInterval) revert TooSoon();
        int24 twap = twapTick();
        (, int24 spot,,,,,) = pool.slot0();
        if (_abs(spot - twap) > m.maxSpotTwapGap) revert PriceManipulated(spot, twap);

        if (p.closeCurrent) _closePosition();

        if (p.swapAmountIn > 0) {
            if (p.swapAmountIn > (p.zeroForOne ? m.maxSwapIn0 : m.maxSwapIn1)) revert SwapTooLarge();
            if (_abs(p.swapLimitTick - twap) > m.maxSwapMove) revert SwapMoveTooFar(p.swapLimitTick, twap);
            _swap(p.zeroForOne, p.swapAmountIn, p.swapLimitTick, p.swapMinOut);
        }

        if (p.mintNew) {
            if (tokenId != 0) revert PositionOpen(); // one position at a time
            int24 width = p.tickUpper - p.tickLower;
            if (width < m.minWidth || width > m.maxWidth) revert BadRange();
            if (p.tickLower < m.stopLower || p.tickUpper > m.stopUpper) revert OutsideStopBand();
            if (p.amount0Desired > m.maxAmount0 || p.amount1Desired > m.maxAmount1) revert AmountTooLarge();
            _mint(p);
        }

        lastRebalance = uint64(block.timestamp);
        emit Decision(p.noteHash);
    }

    /// Exit, step 1: pull all liquidity (principal and fees come back, reported apart) and stop the vault,
    /// so nothing reopens until the owner resumes. Used by the agent's own loss limit. It moves no price
    /// and reads no oracle, so it works even when the pool's history cannot serve the owner's TWAP window.
    function pullLiquidity(bytes32 noteHash) external onlyAgent nonReentrant {
        _closePosition();
        _stop();
        emit Pulled(msg.sender, noteHash);
    }

    /// Exit, step 2 (after a pull): sell the risk token for the base asset, never further than
    /// maxSwapMove past the TWAP. On a thin pool it sells in stages; a call that would sell nothing reverts.
    function exitSwap(bytes32 noteHash) external onlyAgent nonReentrant {
        if (!stopped) revert NotStopped();
        if (tokenId != 0) revert PositionOpen();
        if (_sellToBase(twapTick()) == 0) revert NothingToSell();
        emit Decision(noteHash);
    }

    // ------------------------------------------------------------------ anyone

    /// The band stop: once the TWAP is outside the owner's stop band, anyone may pull the liquidity and
    /// sell to the base asset (the same two steps as the agent's exit, in one call). Each sale is bounded
    /// by maxSwapMove from the TWAP, so on a thin pool one call may sell only part; while the TWAP stays
    /// outside the band, anyone may call again to sell the rest in stages. A call that changes nothing reverts.
    function stopOut() external nonReentrant {
        Mandate memory m = mandate;
        int24 twap = twapTick();
        if (twap >= m.stopLower && twap <= m.stopUpper) revert InsideStopBand(twap);
        bool pulled = tokenId != 0 || !stopped;
        _closePosition();
        _stop();
        uint256 sold = _sellToBase(twap);
        if (!pulled && sold == 0) revert NothingToSell();
        emit StoppedOut(msg.sender, twap, true, bytes32(0));
    }

    // ------------------------------------------------------------------ views

    function twapTick() public view returns (int24) {
        uint32 window = mandate.twapWindow;
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        ago[1] = 0;
        (int56[] memory cum,) = pool.observe(ago);
        int56 delta = cum[1] - cum[0];
        int24 t = int24(delta / int56(uint56(window)));
        if (delta < 0 && (delta % int56(uint56(window)) != 0)) t--;
        return t;
    }

    function getMandate() external view returns (Mandate memory) {
        return mandate;
    }

    // ------------------------------------------------------------------ internal

    function _stop() internal {
        if (!stopped) {
            stopped = true;
            stopCount += 1;
        }
    }

    function _setMandate(Mandate memory m) internal {
        if (
            m.minWidth <= 0 || m.maxWidth < m.minWidth || m.stopLower >= m.stopUpper || m.twapWindow == 0
                || m.maxSpotTwapGap < 0 || m.maxSwapMove < 0
        ) revert BadMandate();
        mandate = m;
        emit MandateSet(m);
    }

    function _mint(RebalanceParams calldata p) internal {
        // the swap in the same move changes balances, so never ask for more than the vault holds now
        uint256 bal0 = IERC20(token0).balanceOf(address(this));
        uint256 bal1 = IERC20(token1).balanceOf(address(this));
        uint256 want0 = p.amount0Desired < bal0 ? p.amount0Desired : bal0;
        uint256 want1 = p.amount1Desired < bal1 ? p.amount1Desired : bal1;
        // approvals exist only for the length of the call that uses them, for exactly its amounts
        IERC20(token0).forceApprove(address(positionManager), want0);
        IERC20(token1).forceApprove(address(positionManager), want1);
        (uint256 id, uint128 liquidity, uint256 a0, uint256 a1) = positionManager.mint(
            IHSKSwapPositionManager.MintParams({
                token0: token0,
                token1: token1,
                fee: fee,
                tickLower: p.tickLower,
                tickUpper: p.tickUpper,
                amount0Desired: want0,
                amount1Desired: want1,
                amount0Min: p.amount0Min,
                amount1Min: p.amount1Min,
                recipient: address(this),
                deadline: block.timestamp
            })
        );
        IERC20(token0).forceApprove(address(positionManager), 0);
        IERC20(token1).forceApprove(address(positionManager), 0);
        tokenId = id;
        emit PositionOpened(id, p.tickLower, p.tickUpper, liquidity, a0, a1);
    }

    function _closePosition() internal {
        uint256 id = tokenId;
        if (id == 0) return;
        // collect() pokes the position first, so this returns exactly the fees earned so far
        (uint256 f0, uint256 f1) = positionManager.collect(
            IHSKSwapPositionManager.CollectParams(id, address(this), type(uint128).max, type(uint128).max)
        );
        (,,,,,,, uint128 liquidity,,,,) = positionManager.positions(id);
        uint256 p0;
        uint256 p1;
        if (liquidity > 0) {
            positionManager.decreaseLiquidity(
                IHSKSwapPositionManager.DecreaseLiquidityParams(id, liquidity, 0, 0, block.timestamp)
            );
            (p0, p1) = positionManager.collect(
                IHSKSwapPositionManager.CollectParams(id, address(this), type(uint128).max, type(uint128).max)
            );
        }
        // the emptied position NFT stays with the vault as the record of this quote (it is not burned)
        tokenId = 0;
        feesEarned0 += f0;
        feesEarned1 += f1;
        emit PositionClosed(id, p0, p1, f0, f1);
    }

    function _sellToBase(int24 twap) internal returns (uint256 sold) {
        Mandate memory m = mandate;
        // sell everything that is not the base asset, but never further than maxSwapMove past the TWAP
        bool zeroForOne = !baseIsToken0; // selling token0 when the base is token1
        uint256 amountIn = IERC20(zeroForOne ? token0 : token1).balanceOf(address(this));
        int24 limit = zeroForOne ? twap - m.maxSwapMove : twap + m.maxSwapMove;
        // In a fast crash the spot may already sit past the limit. Selling there is exactly what the
        // limit forbids, so the vault still closes and stops, keeps the token, and sells nothing.
        (uint160 spotSqrt,,,,,,) = pool.slot0();
        uint160 limitSqrt = TickMath.getSqrtPriceAtTick(_clampTick(limit));
        bool room = zeroForOne ? limitSqrt < spotSqrt : limitSqrt > spotSqrt;
        if (amountIn > 0 && room) sold = _swap(zeroForOne, amountIn, limit, 0);
    }

    /// With a price limit the router may stop early and take less than amountIn: the event and the
    /// return value are what actually left the vault, measured from its balance.
    function _swap(bool zeroForOne, uint256 amountIn, int24 limitTick, uint256 minOut) internal returns (uint256 spent) {
        uint160 limit = TickMath.getSqrtPriceAtTick(_clampTick(limitTick));
        IERC20 tokenIn = IERC20(zeroForOne ? token0 : token1);
        uint256 before = tokenIn.balanceOf(address(this));
        tokenIn.forceApprove(address(router), amountIn);
        uint256 out = router.exactInputSingle(
            IHSKSwapRouter.ExactInputSingleParams({
                tokenIn: zeroForOne ? token0 : token1,
                tokenOut: zeroForOne ? token1 : token0,
                fee: fee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: minOut,
                sqrtPriceLimitX96: limit
            })
        );
        tokenIn.forceApprove(address(router), 0); // a sale stopped early by its price limit leaves no allowance behind
        spent = before - tokenIn.balanceOf(address(this));
        emit Swapped(zeroForOne, spent, out, limitTick);
    }

    function _clampTick(int24 t) internal pure returns (int24) {
        if (t <= TickMath.MIN_TICK) return TickMath.MIN_TICK + 1;
        if (t >= TickMath.MAX_TICK) return TickMath.MAX_TICK - 1;
        return t;
    }

    function _abs(int24 x) internal pure returns (int24) {
        return x < 0 ? -x : x;
    }
}
