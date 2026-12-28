/**
 * Blended cost ledger — DOM-free core.
 *
 * Turns a normally append-only event stream into positions, three cost lenses, and
 * a TWS reconciliation diff. No DOM, no WebSocket, no timers, no clock
 * except the `today` the caller passes in: everything here is
 * deterministic and unit-tested in Node.
 *
 * Conventions that the rest of the feature depends on:
 *
 * - cashAmount is the account cash delta: positive received, negative paid,
 *   fees already inside it. Every total is a sum of stored cash, never a
 *   re-derivation of intent from a "kind".
 * - An assignment row's cash is the share delivery at the strike only. The
 *   premium was banked when the contract was opened, so counting it again
 *   here would double-count it.
 * - Premium is realized proportionally as a contract is closed, so a
 *   partial buy-back splits correctly between realized and still-at-risk.
 * - Nothing here writes: reconciliation produces *drafts* for a human to
 *   confirm, because an auto-written event corrupts the record silently.
 */

(function attachCostBasisCore(globalScope) {
    'use strict';

    // The only actions the ledger page may ever send. The page script routes
    // every outbound request through this list, so orders, market-data
    // subscriptions, and execution actions are structurally impossible. The
    // catalogue lives in js/cost_basis_common.js, shared with the FOP page;
    // it must load first.
    const common = globalScope.OptionComboCostBasisCommon;
    if (!common) {
        throw new Error('js/cost_basis_common.js must load before js/cost_basis_core.js');
    }
    const ALLOWED_CLIENT_ACTIONS = common.actionsForPage('equity');

    // FUT/FOP ledgers are frozen until the standalone FOP ledger ships
    // (CODE PLAN/COST_BASIS_FOP_STANDALONE_PLAN.md §2, §13 P0): this engine
    // keys a futures position by the first six digits of its date and so can
    // merge different months. The store refuses these writes as well; this
    // list only keeps the page from sending them. Reading, export and
    // whole-book deletion stay open.
    const FUTURES_FROZEN_WRITE_ACTIONS = Object.freeze([
        'append_cost_basis_event',
        'void_cost_basis_event',
        'append_cost_basis_split_group',
        'void_cost_basis_split_group',
        'import_cost_basis_events',
        'save_cost_basis_snapshot',
        'rebuild_cost_basis_book',
        'restore_cost_basis_reset',
        'restore_cost_basis_backup',
    ]);

    const FUTURES_FROZEN_MESSAGE = '旧格式 FUT/FOP 账本：旧引擎可能把不同期货月份合并计算，'
        + '已经退役；本页只显示它的身份，只能导出原始记录或整本删除。'
        + '期货与期货期权请在 FOP 账本页面（cost_basis_fop.html）建账。';

    const EVENT_KINDS = Object.freeze([
        'opening_balance', 'share_trade', 'option_trade', 'option_assignment',
        'option_exercise', 'option_expiry', 'dividend', 'fee', 'split',
        'manual_adjust', 'option_split',
    ]);

    // Kinds that exist only inside a split group. They are written and voided
    // with the whole group, never through the single-row entry form.
    const GROUP_ONLY_EVENT_KINDS = Object.freeze(['option_split']);

    // Tax the broker withheld from (or refunded on) this underlying's
    // dividends. Still a fee event for cash purposes; tracked separately so
    // the income view can show dividends after tax without double-counting.
    const DIVIDEND_WITHHOLDING_TAGS = Object.freeze([
        'withholding_tax', 'withholding_tax_refund',
    ]);

    const OPTION_KINDS = Object.freeze([
        'option_trade', 'option_assignment', 'option_exercise', 'option_expiry',
    ]);

    const CLOSING_KINDS = Object.freeze([
        'option_assignment', 'option_exercise', 'option_expiry',
    ]);

    function _isClosingOptionEvent(event) {
        return CLOSING_KINDS.indexOf((event || {}).kind) >= 0
            || ((event || {}).kind === 'option_trade'
                && (event || {}).tag === 'ibkr_close');
    }

    function _closeOverdraws(position, contracts) {
        const current = _number(position);
        const change = _number(contracts);
        if (change > 0) return current > -change + SHARE_EPSILON;
        if (change < 0) return current < -change - SHARE_EPSILON;
        return true;
    }

    function _ibkrOpenOpposes(position, contracts) {
        const current = _number(position);
        const change = _number(contracts);
        return Math.abs(current) > SHARE_EPSILON
            && Math.abs(change) > SHARE_EPSILON
            && Math.sign(current) !== Math.sign(change);
    }

    function _ibkrCloseOpenInvalid(position, contracts) {
        return !_ibkrOpenOpposes(position, contracts)
            || Math.abs(_number(contracts)) <= Math.abs(_number(position)) + SHARE_EPSILON;
    }

    const BASIS_MODES = Object.freeze(['net_cash', 'stock_only', 'tax_adjusted']);

    const EPSILON = 1e-9;
    const SHARE_EPSILON = 1e-6;

    function _number(value) {
        const parsed = typeof value === 'number' ? value : parseFloat(value);
        return Number.isFinite(parsed) ? parsed : 0;
    }

    function _finiteOrNull(value) {
        if (value === null || value === undefined || value === '') return null;
        const parsed = typeof value === 'number' ? value : parseFloat(value);
        return Number.isFinite(parsed) ? parsed : null;
    }

    function _upper(value) {
        return String(value === null || value === undefined ? '' : value)
            .trim().replace(/\s+/g, ' ').toUpperCase();
    }

    /**
     * Why a request must not be sent while FUT/FOP ledgers are frozen, or ''.
     *
     * `book` is the ledger the request targets, looked up by the caller from
     * `fields.bookId`; a new ledger is judged by the secType it asks for.
     */
    function frozenFuturesWriteReason(action, fields, book) {
        if (action === 'create_cost_basis_book') {
            return _upper((fields || {}).secType) === 'FUT' ? FUTURES_FROZEN_MESSAGE : '';
        }
        if (FUTURES_FROZEN_WRITE_ACTIONS.indexOf(action) < 0) return '';
        return book && _upper(book.secType) === 'FUT' ? FUTURES_FROZEN_MESSAGE : '';
    }

    function _dateDigits(value) {
        return String(value === null || value === undefined ? '' : value).replace(/[^0-9]/g, '');
    }

    function _round(value, places) {
        const factor = Math.pow(10, places);
        return Math.round((value + Number.EPSILON) * factor) / factor;
    }

    /**
     * Identity of one option contract inside one account.
     *
     * The strike is rounded so a ledger row and a TWS snapshot land on the
     * same key despite float noise, and the deliverable size is part of the
     * key: an adjusted contract shares a strike and an expiry with the
     * standard one but delivers a different number of shares, so merging
     * them would blend two unrelated positions and their premium.
     *
     * conId is deliberately NOT the key. A ledger row typed by hand has no
     * conId while a TWS position always does, so keying on it would split
     * the very rows reconciliation exists to match. It is stored on the
     * event for audit instead.
     */
    function contractKey(descriptor) {
        const item = descriptor || {};
        const strike = _finiteOrNull(item.strike);
        const perContract = _finiteOrNull(
            item.sharesPerContract === undefined || item.sharesPerContract === null
                ? item.multiplier : item.sharesPerContract);
        return [
            String(item.account || ''),
            _upper(item.right).slice(0, 1),
            strike === null ? '' : strike.toFixed(4),
            _dateDigits(item.expiry || item.expDate).slice(0, 8),
            perContract === null ? '' : String(Math.abs(perContract)),
        ].join('|');
    }

    // ------------------------------------------------------------------
    // Standard forward splits. See CODE PLAN/COST_BASIS_CORPORATE_ACTIONS_PLAN.md
    // §15: a split is recorded as a group of rows sharing `splitGroup`; the
    // group's `split` row is its header and each `option_split` row moves
    // one option series to its adjusted series.
    // ------------------------------------------------------------------

    const MAX_SPLIT_RATIO = 100;

    /**
     * A split group's rows apply before every ordinary row of their trade
     * date: a split takes effect at the open of the ex-date, so a fill that
     * day is already in post-split units. Ordinary rows keep their order.
     */
    function splitPhase(event) {
        return event && event.splitGroup ? 0 : 1;
    }

    /**
     * The one economic order of ledger rows: trade date, split phase,
     * broker second (end of day when unknown), then insertion sequence.
     * The store's _EVENT_ORDER_SQL and the importer must agree with it;
     * tests/fixtures/cost_basis_event_order_vectors.json holds the cases.
     */
    function compareEventOrder(left, right) {
        const leftDate = String((left && left.tradeDate) || '');
        const rightDate = String((right && right.tradeDate) || '');
        if (leftDate !== rightDate) return leftDate < rightDate ? -1 : 1;
        const phase = splitPhase(left) - splitPhase(right);
        if (phase) return phase;
        const leftTimestamp = String(
            (left && left.brokerTimestamp) || `${leftDate}T23:59:59`);
        const rightTimestamp = String(
            (right && right.brokerTimestamp) || `${rightDate}T23:59:59`);
        if (leftTimestamp !== rightTimestamp) {
            return leftTimestamp < rightTimestamp ? -1 : 1;
        }
        return _number(left && left.seq) - _number(right && right.seq);
    }

    function isStandardSplitRatio(ratio) {
        return Number.isInteger(ratio) && ratio >= 2 && ratio <= MAX_SPLIT_RATIO;
    }

    /**
     * A strike as exact integer cents, or null when it is not a whole cent.
     *
     * Decimal text is read exactly, so only zero digits may follow the
     * cents. A stored number is binary, so it is read at eight decimals,
     * far below any listed strike increment. Nothing is rounded to a cent.
     */
    function strikeToCents(value) {
        if (value === null || value === undefined || value === '') return null;
        let whole;
        let fraction;
        if (typeof value === 'string') {
            const match = /^(\d+)(?:\.(\d+))?$/.exec(value.trim());
            if (!match) return null;
            whole = match[1];
            fraction = match[2] || '';
        } else {
            const number = Number(value);
            if (!Number.isFinite(number) || number <= 0) return null;
            const match = /^(\d+)\.(\d{8})$/.exec(number.toFixed(8));
            if (!match) return null;
            whole = match[1];
            fraction = match[2];
        }
        if (/[1-9]/.test(fraction.slice(2))) return null;
        const cents = Number(whole) * 100 + Number(fraction.slice(0, 2).padEnd(2, '0'));
        return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
    }

    /**
     * The adjusted strike of a standard n:1 split, in integer cents.
     *
     * Integer division with half-up rounding of the remainder. This is the
     * rule OCC memo #57592 applies (all 167 listed series, including
     * 99.97 -> 49.99); floating division followed by toFixed gets three of
     * them wrong. Other memos must be checked before reusing it.
     */
    function splitStrikeCents(cents, ratio) {
        if (!Number.isSafeInteger(cents) || cents <= 0) return null;
        if (!isStandardSplitRatio(ratio)) return null;
        const quotient = Math.floor(cents / ratio);
        const remainder = cents - quotient * ratio;
        const adjusted = 2 * remainder >= ratio ? quotient + 1 : quotient;
        return adjusted > 0 ? adjusted : null;
    }

    /** { fromCents, toCents, toStrike } for one strike, or null. */
    function splitStrike(strike, ratio) {
        const fromCents = strikeToCents(strike);
        const toCents = fromCents === null ? null : splitStrikeCents(fromCents, ratio);
        if (toCents === null) return null;
        return { fromCents, toCents, toStrike: toCents / 100 };
    }

    /**
     * The option root a local symbol names: `TQQQ` for the OCC form
     * `TQQQ  251219P00100000` and for IBKR's `TQQQ 19DEC25 100 P`. An
     * adjusted class keeps its own root (`2TQQQ`), which is how it is told
     * apart from the standard class of the same underlying.
     */
    function optionRoot(localSymbol) {
        const text = _upper(localSymbol);
        if (!text) return '';
        const occ = /^([A-Z0-9.]{1,6}) ?\d{6}[CP]\d{8}$/.exec(text);
        if (occ) return occ[1];
        const lead = /^([A-Z0-9][A-Z0-9.\-]*)/.exec(text);
        return lead ? lead[1] : '';
    }

    function _optionMovement(event, side, overrides) {
        return Object.assign({
            event,
            side,
            kind: event.kind,
            tradeDate: event.tradeDate,
            seq: event.seq,
            splitGroup: event.splitGroup || null,
            account: event.account,
            right: event.right,
            strike: event.strike,
            expiry: event.expiry,
            sharesPerContract: event.sharesPerContract,
            conId: event.conId === undefined ? null : event.conId,
            localSymbol: event.localSymbol || '',
            contracts: event.contracts,
        }, overrides || {});
    }

    /**
     * The option position changes one stored row makes.
     *
     * An `option_split` row moves one series out and its adjusted series
     * in, so anything that walks contract positions must read rows through
     * this rather than `contracts` / `strike` directly, or it sees only the
     * outgoing half. Every other option row moves exactly one series.
     */
    function optionMovements(event) {
        if (!event || typeof event !== 'object') return [];
        if (event.kind === 'option_split') {
            return [
                _optionMovement(event, 'split_out'),
                _optionMovement(event, 'split_in', {
                    strike: event.splitToStrike,
                    conId: event.splitToConId === undefined ? null : event.splitToConId,
                    localSymbol: event.splitToLocalSymbol || '',
                    contracts: event.splitToContracts,
                }),
            ];
        }
        if (OPTION_KINDS.indexOf(event.kind) >= 0) return [_optionMovement(event, 'trade')];
        return [];
    }

    function _isSplitGroupHeader(event) {
        return Boolean(event && event.kind === 'split' && event.splitGroup
            && !event.voidedAtUtc && event.includeInCost !== false);
    }

    /**
     * How many split groups each row's account had applied before it.
     *
     * After a 2:1 split the old K100 series trades as K50 while the old K50
     * becomes K25, so a pre-split and a post-split contract can share every
     * structural field and even the OCC symbol. Resolving identities per
     * epoch keeps them apart. A row on a group's own trade date is already
     * post-split because the group sorts first. A legacy `split` row has no
     * group and starts no epoch, so existing ledgers resolve as before.
     *
     * `orderedEvents` must already be in compareEventOrder order. The
     * result maps each row to its epoch; a group's own rows get the epoch
     * before the split, which is the side their `split_out` half belongs to.
     */
    function splitEpochs(orderedEvents) {
        const list = Array.isArray(orderedEvents) ? orderedEvents : [];
        const counts = new Map();
        const groupEpochs = new Map();
        const epochs = new Map();
        list.forEach((event) => {
            if (!_isSplitGroupHeader(event)) return;
            const account = String(event.account || '');
            const before = counts.get(account) || 0;
            groupEpochs.set(event.splitGroup, before);
            counts.set(account, before + 1);
        });
        counts.clear();
        list.forEach((event) => {
            if (!event || typeof event !== 'object') return;
            const account = String(event.account || '');
            if (event.splitGroup && groupEpochs.has(event.splitGroup)) {
                epochs.set(event, groupEpochs.get(event.splitGroup));
                if (_isSplitGroupHeader(event)) counts.set(account, (counts.get(account) || 0) + 1);
                return;
            }
            epochs.set(event, counts.get(account) || 0);
        });
        return epochs;
    }

    /**
     * Resolve the broker identity inside each structural contract group.
     *
     * Structure remains the common denominator for hand-entered rows, but
     * two concrete IB contracts must never share one running position. An
     * unidentified row may join a concrete identity only when that identity
     * is unique inside the structural group; otherwise it stays in an
     * explicit ambiguous bucket and cannot silently close either contract.
     *
     * `epochOf(item)` optionally names the item's split epoch (see
     * splitEpochs). Groups never span epochs, and a non-zero epoch is part
     * of the running-position key; epoch 0 keys are unchanged.
     */
    function _buildIdentityResolution(items, epochOf) {
        const epochFor = typeof epochOf === 'function'
            ? (item) => Number(epochOf(item)) || 0
            : () => 0;
        const groupKeyOf = (item) => {
            const epoch = epochFor(item);
            return epoch ? `${contractKey(item)}|s${epoch}` : contractKey(item);
        };
        const groups = new Map();
        (Array.isArray(items) ? items : []).forEach((item) => {
            if (!item || (!item.right && OPTION_KINDS.indexOf(item.kind) < 0)) return;
            const structuralKey = contractKey(item);
            const groupKey = groupKeyOf(item);
            const conId = item.conId === null || item.conId === undefined
                || item.conId === '' ? '' : String(item.conId);
            const localSymbol = _upper(item.localSymbol);
            const group = groups.get(groupKey) || {
                structuralKey,
                conIds: new Set(),
                localSymbols: new Set(),
                localToConIds: new Map(),
            };
            if (conId) group.conIds.add(conId);
            if (localSymbol) group.localSymbols.add(localSymbol);
            if (conId && localSymbol) {
                const mapped = group.localToConIds.get(localSymbol) || new Set();
                mapped.add(conId);
                group.localToConIds.set(localSymbol, mapped);
            }
            groups.set(groupKey, group);
        });

        const byItem = new Map();
        (Array.isArray(items) ? items : []).forEach((item) => {
            if (!item || (!item.right && OPTION_KINDS.indexOf(item.kind) < 0)) return;
            const structuralKey = contractKey(item);
            const groupKey = groupKeyOf(item);
            const group = groups.get(groupKey);
            const conId = item.conId === null || item.conId === undefined
                || item.conId === '' ? '' : String(item.conId);
            const localSymbol = _upper(item.localSymbol);
            let identity = '';
            let ambiguous = item.identityConflict === true;

            if (conId) {
                identity = `con:${conId}`;
            } else if (group.conIds.size) {
                const mapped = localSymbol && group.localToConIds.get(localSymbol);
                if (mapped && mapped.size === 1) {
                    identity = `con:${Array.from(mapped)[0]}`;
                } else if (!localSymbol && group.conIds.size === 1) {
                    // A truly identity-less manual row may use the only
                    // candidate. A row carrying a different localSymbol is
                    // evidence of another contract, not missing evidence
                    // about this one, and must remain fail-closed.
                    identity = `con:${Array.from(group.conIds)[0]}`;
                } else {
                    identity = localSymbol ? `ambiguous:${localSymbol}` : 'ambiguous';
                    ambiguous = true;
                }
            } else if (localSymbol) {
                identity = `local:${localSymbol}`;
            } else if (group.localSymbols.size === 1) {
                identity = `local:${Array.from(group.localSymbols)[0]}`;
            } else if (group.localSymbols.size > 1) {
                identity = 'ambiguous';
                ambiguous = true;
            }

            const groupConflict = group.conIds.size > 1
                || (group.conIds.size === 0 && group.localSymbols.size > 1);
            byItem.set(item, {
                structuralKey,
                splitEpoch: epochFor(item),
                identity,
                key: identity ? `${groupKey}|#${identity}` : groupKey,
                ambiguous,
                groupConflict,
            });
        });
        return { groups, byItem };
    }

    /**
     * The cash a row implies, or null when the kind has no derivation. One
     * formula covers both directions: selling five puts at 1.20 gives
     * contracts = -5 and therefore a positive cash amount.
     */
    function deriveCashAmount(event) {
        const item = event || {};
        const fees = _number(item.fees);
        const shares = _finiteOrNull(item.shares);
        const price = _finiteOrNull(item.price);
        const contracts = _finiteOrNull(item.contracts);
        const strike = _finiteOrNull(item.strike);
        const perContract = _finiteOrNull(item.sharesPerContract);

        switch (item.kind) {
            case 'share_trade':
            case 'opening_balance':
                if (shares === null || price === null) return null;
                return _round(-(shares * price) - fees, 6);
            case 'option_trade':
                if (contracts === null || price === null || !perContract) return null;
                return _round(-(contracts * perContract * price) - fees, 6);
            case 'option_assignment':
            case 'option_exercise':
                if (shares === null || strike === null) return null;
                return _round(-(shares * strike) - fees, 6);
            case 'option_expiry':
                return _round(-fees, 6);
            case 'split':
            case 'option_split':
                return 0;
            default:
                return null;
        }
    }

    /**
     * Shares a delivery row moves, with the sign fixed by right and side.
     * Used to pre-fill drafts, never to override a stored value.
     */
    function deliveredShares(kind, right, contracts, sharesPerContract) {
        const magnitude = Math.abs(_number(contracts)) * Math.abs(_number(sharesPerContract));
        const rightCode = _upper(right).slice(0, 1);
        const acquires = kind === 'option_assignment' ? rightCode === 'P' : rightCode === 'C';
        return acquires ? magnitude : -magnitude;
    }

    function _emptyAccountState(account) {
        return {
            account,
            shares: 0,
            netCash: 0,
            optionPremiumNet: 0,
            realizedPremium: 0,
            openPremium: 0,
            shareAcquisitionCost: 0,
            shareDisposalProceeds: 0,
            dividends: 0,
            dividendWithholding: 0,
            withholdingFees: 0,
            fees: 0,
            stockBasis: 0,
            stockRealized: 0,
            taxBasis: 0,
            taxRealized: 0,
            taxRealizedPremium: 0,
            contracts: new Map(),
            identityWarnings: new Set(),
            warnings: [],
            openingRecordDate: '',
        };
    }

    function _contractState(descriptor, resolved) {
        return {
            contracts: 0,
            openPremium: 0,
            realizedPremium: 0,
            // Display-only seller-premium buckets. The economic ledger above
            // remains net of every option cash flow, while these two fields
            // deliberately ignore Long Call / Put purchases and disposals so
            // protection/convexity spend is never presented as negative
            // premium income.
            openShortPremium: 0,
            realizedShortPremium: 0,
            right: _upper((descriptor || {}).right).slice(0, 1),
            strike: _finiteOrNull((descriptor || {}).strike),
            expiry: _dateDigits((descriptor || {}).expiry).slice(0, 8),
            sharesPerContract: _finiteOrNull((descriptor || {}).sharesPerContract),
            conIds: new Set(),
            localSymbols: new Set(),
            structuralKey: resolved ? resolved.structuralKey : contractKey(descriptor),
            identity: resolved ? resolved.identity : '',
            identityConflict: Boolean(resolved && resolved.ambiguous),
            splitEpoch: resolved ? resolved.splitEpoch || 0 : 0,
        };
    }

    /**
     * Watch a structural group for two genuinely different contracts.
     *
     * Structure - account, right, strike, expiry, deliverable size - is what
     * every source can supply, so it has to stay the grouping key: a
     * hand-typed row has no conId while a TWS position always does, and
     * keying on conId would split exactly the rows reconciliation exists to
     * match. But two different conIds under one structural key mean two real
     * contracts (SPX and SPXW can share a strike, an expiry and a
     * multiplier), and quietly netting them would blend unrelated positions.
     * They are flagged for a human instead of silently merged.
     */
    function _trackIdentity(contractState, event) {
        const conId = event.conId === null || event.conId === undefined
            || event.conId === '' ? '' : String(event.conId);
        const localSymbol = _upper(event.localSymbol);
        if (conId) contractState.conIds.add(conId);
        if (localSymbol) contractState.localSymbols.add(localSymbol);
        // Contract numbers decide when any row carries one. Rows that carry
        // none are simply less specific about the SAME contract - a
        // hand-typed row has no number while an imported one does - so they
        // must not be read as a second contract. Local symbols only arbitrate
        // when nothing better exists.
        contractState.identityConflict = contractState.identityConflict
            || contractState.conIds.size > 1
            || (contractState.conIds.size === 0
                && contractState.localSymbols.size > 1);
    }

    /**
     * Move a contract's position and split its premium between realized and
     * still-at-risk.
     *
     * A close realizes the same fraction of the accumulated premium as the
     * fraction of the position it closes, so buying back two of five short
     * puts realizes two fifths of the credit plus the whole debit it just
     * paid. Returns the premium realized by this row, which the tax lens
     * needs in order to roll an assignment's premium into the share basis.
     */
    function _applyContractRow(state, delta, premiumCash) {
        const prior = state.contracts;
        const magnitude = Math.abs(delta);
        let closing = 0;
        if (Math.abs(prior) > EPSILON && Math.sign(delta) === -Math.sign(prior)) {
            closing = Math.min(magnitude, Math.abs(prior));
        }

        let realizedThisRow = 0;
        if (closing > EPSILON && Math.abs(prior) > EPSILON) {
            const fraction = closing / Math.abs(prior);
            const slice = state.openPremium * fraction;
            state.openPremium -= slice;
            state.realizedPremium += slice;
            realizedThisRow += slice;
        }
        if (Math.abs(premiumCash) > EPSILON) {
            const closingShare = magnitude > EPSILON ? closing / magnitude : 0;
            const realizedPart = premiumCash * closingShare;
            state.realizedPremium += realizedPart;
            state.openPremium += premiumCash - realizedPart;
            realizedThisRow += realizedPart;
        }

        // Track the Short-option strategy independently from the net option
        // cash above. A single fill may cross through zero, so allocate its
        // cash per contract between the closing/opening slices instead of
        // classifying the whole row by its final direction.
        const closingShort = prior < -EPSILON && delta > EPSILON
            ? Math.min(delta, Math.abs(prior)) : 0;
        const closingLong = prior > EPSILON && delta < -EPSILON
            ? Math.min(magnitude, prior) : 0;
        const openingShort = delta < -EPSILON
            ? Math.max(0, magnitude - closingLong) : 0;
        let realizedShortThisRow = 0;
        if (closingShort > EPSILON) {
            const fraction = closingShort / Math.abs(prior);
            const slice = state.openShortPremium * fraction;
            state.openShortPremium -= slice;
            state.realizedShortPremium += slice;
            realizedShortThisRow += slice;

            const closingCash = magnitude > EPSILON
                ? premiumCash * (closingShort / magnitude) : 0;
            state.realizedShortPremium += closingCash;
            realizedShortThisRow += closingCash;
        }
        if (openingShort > EPSILON && magnitude > EPSILON) {
            state.openShortPremium += premiumCash * (openingShort / magnitude);
        }
        state.contracts = prior + delta;
        return {
            realized: realizedThisRow,
            shortRealized: realizedShortThisRow,
        };
    }

    /**
     * Move a share lot through one lens, splitting the trade at zero.
     *
     * A single trade can close the whole position AND open the opposite one -
     * selling 200 when you hold 100 realizes a gain on 100 and shorts the
     * other 100. Treating it as one block would carry the old average into a
     * position it has nothing to do with, so the quantity that closes is
     * settled against the existing average and the remainder starts a fresh
     * position at this trade's own price. Fees follow the split pro rata.
     */
    function _applyShareLot(account, shares, price, fees, lens) {
        const basisKey = lens === 'tax' ? 'taxBasis' : 'stockBasis';
        const realizedKey = lens === 'tax' ? 'taxRealized' : 'stockRealized';
        const priorShares = account.shares;
        const magnitude = Math.abs(shares);
        if (magnitude <= SHARE_EPSILON) return;

        const opposes = Math.abs(priorShares) > SHARE_EPSILON
            && Math.sign(shares) === -Math.sign(priorShares);
        const closing = opposes ? Math.min(magnitude, Math.abs(priorShares)) : 0;
        const opening = magnitude - closing;
        const closingFees = fees * (closing / magnitude);
        const openingFees = fees - closingFees;

        if (closing > SHARE_EPSILON) {
            const average = account[basisKey] / priorShares;
            // Realized on the closed part, signed so that closing a short
            // profits when the buy-back price is below the average.
            const direction = priorShares > 0 ? 1 : -1;
            account[realizedKey] += direction * closing * (price - average) - closingFees;
            account[basisKey] -= average * closing * direction;
        }
        if (opening > SHARE_EPSILON) {
            const direction = Math.sign(shares);
            account[basisKey] += direction * opening * price + openingFees;
        }
    }

    function _inWindow(event, startDate, endDate) {
        const date = String(event.tradeDate || '');
        if (startDate && date < startDate) return false;
        if (endDate && date > endDate) return false;
        return true;
    }

    function _sortEvents(events) {
        return events.slice().sort(compareEventOrder);
    }

    /**
     * FUT ledgers are computed only by the standalone FOP ledger
     * (js/cost_basis_fop_core.js, plan §13.3 P6): this engine never replays
     * one, so a legacy FUT ledger shows its raw rows and nothing computed.
     */
    function _refuseFutures(secType) {
        if (_upper(secType) === 'FUT') {
            throw new Error('FUT ledgers are computed by the standalone FOP ledger (cost_basis_fop.html), '
                + 'not by the stock engine');
        }
    }

    /**
     * Fold the event stream into per-account and combined state.
     *
     * options: { accounts, startDate, endDate, includeExcluded, referencePrice }
     * accounts = null means every account in the stream.
     */
    function computeLedger(events, options) {
        const opts = options || {};
        _refuseFutures(opts.secType);
        const accountFilter = Array.isArray(opts.accounts) && opts.accounts.length
            ? new Set(opts.accounts.map((item) => String(item)))
            : null;
        const startDate = String(opts.startDate || '');
        const endDate = String(opts.endDate || '');
        const includeExcluded = opts.includeExcluded === true;

        const accounts = new Map();
        const rows = [];
        const warnings = [];
        // When each slice of premium stopped being at risk, so an income
        // window can be built from realization dates rather than trade dates.
        const realizations = [];
        let runningShares = 0;
        let runningNetCash = 0;

        const ordered = _sortEvents(Array.isArray(events) ? events : []);
        // Epochs count every applied split group, including ones outside the
        // account filter's rows or the date window: they still divide time.
        const epochs = splitEpochs(ordered);
        // An option_split row is resolved as its two movements: the series it
        // empties (pre-split epoch) and the adjusted series it fills.
        const movementsByEvent = new Map();
        const identityItems = [];
        ordered.forEach((event) => {
            if (!event || event.voidedAtUtc) return;
            if (event.kind !== 'option_split' && OPTION_KINDS.indexOf(event.kind) < 0) return;
            const account = String(event.account || '');
            if (accountFilter && !accountFilter.has(account)) return;
            if (!_inWindow(event, startDate, endDate)) return;
            if (event.includeInCost === false && !includeExcluded) return;
            if (event.kind === 'option_split') {
                const movements = optionMovements(event);
                movementsByEvent.set(event, movements);
                identityItems.push(...movements);
            } else {
                identityItems.push(event);
            }
        });
        const identityResolution = _buildIdentityResolution(identityItems, (item) => {
            if (item && item.side && item.event) {
                const before = epochs.get(item.event) || 0;
                return item.side === 'split_in' ? before + 1 : before;
            }
            return epochs.get(item);
        }).byItem;
        const splitGroups = _collectSplitGroups(ordered);
        const splitContext = { epochs, identityResolution, movementsByEvent, applied: new Set() };
        // The last trade date on which each account moved shares, to flag a
        // legacy split row that sorts after that day's post-split fills.
        const lastShareDate = new Map();
        ordered.forEach((event) => {
            if (!event || typeof event !== 'object') return;
            const account = String(event.account || '');
            const bookWideSplit = event.kind === 'split' && !account && !event.splitGroup;
            if (accountFilter && !accountFilter.has(account) && !bookWideSplit) return;
            if (!_inWindow(event, startDate, endDate)) return;

            if (event.voidedAtUtc) {
                // Excluded from every total, but kept in the flow: an audit
                // trail that hides its own corrections is not an audit trail,
                // and the export is the artefact someone reconciles against.
                rows.push({
                    event,
                    voided: true,
                    excluded: true,
                    runningShares,
                    runningNetCash,
                    runningCostPerShare: Math.abs(runningShares) > SHARE_EPSILON
                        ? _round(-runningNetCash / runningShares, 6)
                        : null,
                });
                return;
            }

            const excluded = event.includeInCost === false && !includeExcluded;
            // A split with no account applies to every account already in
            // scope. Creating a state for the empty account name would
            // invent a phantom account in every per-account view and in the
            // reconciliation table.
            let state = accounts.get(account);
            if (!state && !bookWideSplit) {
                state = _emptyAccountState(account);
                accounts.set(account, state);
            }

            if (!excluded) {
                if (event.kind === 'split' && !event.splitGroup) {
                    const targets = bookWideSplit ? Array.from(accounts.values()) : [state];
                    targets.forEach((target) => {
                        const warning = `legacy_split_same_day:${event.tradeDate}`;
                        if (lastShareDate.get(target.account) === event.tradeDate
                            && target.warnings.indexOf(warning) < 0) {
                            target.warnings.push(warning);
                        }
                    });
                }
                if (Math.abs(_number(event.shares)) > SHARE_EPSILON) {
                    lastShareDate.set(account, String(event.tradeDate || ''));
                }
                const group = event.splitGroup ? splitGroups.get(event.splitGroup) : null;
                const delta = group
                    ? _applySplitGroupRow(state, event, group, splitContext)
                    : (bookWideSplit
                        ? _applySplit(Array.from(accounts.values()), event)
                        : _applyEventToAccount(
                            state, event, realizations, identityResolution));
                if (delta !== null) {
                    runningShares = _round(runningShares + delta, 6);
                    runningNetCash = _round(
                        runningNetCash + _number(event.cashAmount), 6);
                }
            }

            // `runningCostPerShare` is the audit column: raw running net
            // cash over running shares, every cash flow included. It is NOT
            // the headline `blendedCost` / `blendedCostIfExpired` lens, which
            // deliberately excludes Long Call/Put premium so that protective
            // positions never pollute the short-premium cost of the
            // underlying (see `_attachCostLenses`). The two columns are
            // expected to differ whenever long protection has been bought;
            // do not "fix" one to match the other.
            rows.push({
                event,
                voided: false,
                excluded,
                runningShares,
                runningNetCash,
                runningCostPerShare: Math.abs(runningShares) > SHARE_EPSILON
                    ? _round(-runningNetCash / runningShares, 6)
                    : null,
            });
        });

        const perAccount = {};
        accounts.forEach((state, account) => {
            perAccount[account] = _finalizeAccount(state, opts);
        });
        const combined = _combineAccounts(Object.values(perAccount), opts);

        return {
            accounts: Array.from(accounts.keys()).sort(),
            perAccount,
            combined,
            rows,
            openOptions: _collectOpenOptions(accounts),
            realizations,
            warnings: warnings.concat(
                Array.from(accounts.values()).reduce(
                    (all, state) => all.concat(state.warnings), [])),
        };
    }

    /**
     * Multiply share counts by the ratio. Total dollars do not change across
     * a split, so both bases stay put and the average per share falls out
     * correctly on its own. Returns the share change, which the flow table's
     * running column needs.
     *
     * An option open across a split has terms the exchange adjusted in ways
     * this ledger cannot guess, so it is flagged for a human rather than
     * silently carried at its old strike and multiplier.
     */
    /**
     * Split groups by id, each with its header, option rows and a validity
     * verdict. Only a group with exactly one header, one account, one date
     * and one integer forward ratio, and no plain split row recording the
     * same split, is applied; anything else is reported, never guessed at.
     */
    function _collectSplitGroups(ordered) {
        const groups = new Map();
        const legacyDates = new Set();
        ordered.forEach((event) => {
            if (!event || event.voidedAtUtc) return;
            if (event.kind === 'split' && !event.splitGroup && event.includeInCost !== false) {
                legacyDates.add(`${String(event.account || '')}|${event.tradeDate}`);
            }
            if (!event.splitGroup || (event.kind !== 'split' && event.kind !== 'option_split')) return;
            const group = groups.get(event.splitGroup)
                || { id: event.splitGroup, headers: [], legs: [], rows: [] };
            group.rows.push(event);
            (event.kind === 'split' ? group.headers : group.legs).push(event);
            groups.set(event.splitGroup, group);
        });
        groups.forEach((group) => {
            const header = group.headers.length === 1 ? group.headers[0] : null;
            group.header = header;
            group.ratio = header ? _number(header.splitRatio) : NaN;
            const account = header ? String(header.account || '') : '';
            group.invalid = !header || !account || !isStandardSplitRatio(group.ratio)
                || group.rows.some((row) => row.tradeDate !== header.tradeDate
                    || String(row.account || '') !== account || row.includeInCost === false)
                || group.legs.some((leg) => _number(leg.splitRatio) !== group.ratio)
                || legacyDates.has(`${account}|${header.tradeDate}`)
                || legacyDates.has(`|${header.tradeDate}`);
        });
        return groups;
    }

    /** The first row of a group applies the whole group; the rest move nothing. */
    function _applySplitGroupRow(state, event, group, context) {
        if (context.applied.has(group.id)) return 0;
        context.applied.add(group.id);
        if (group.invalid) {
            state.warnings.push(`split_group_invalid:${group.id}`);
            return 0;
        }
        return _applySplitGroup(state, group, context);
    }

    /**
     * Apply one standard split to one account, atomically.
     *
     * Shares scale by the ratio with every cost total unchanged. Each option
     * row moves its whole source position, with the premium still at risk,
     * to the adjusted series; realized premium and its dates stay where they
     * were. All sources are frozen before any destination is filled, so a
     * K100 -> K50 row can never be converted again by a K50 -> K25 row of
     * the same split. A leg that does not empty its source, or a live
     * series the group left behind, is reported (the store refuses both).
     */
    function _applySplitGroup(state, group, context) {
        const header = group.header;
        const ratio = group.ratio;
        const before = state.shares;
        state.shares = _round(before * ratio, 6);
        const preEpoch = context.epochs.get(header) || 0;
        const expiryFloor = _dateDigits(header.tradeDate);
        const transfers = [];
        const sources = new Set();
        group.legs.forEach((leg) => {
            const movements = context.movementsByEvent.get(leg) || [];
            const out = movements[0];
            const into = movements[1];
            const outResolved = out && context.identityResolution.get(out);
            const inResolved = into && context.identityResolution.get(into);
            if (!outResolved || !inResolved) {
                state.warnings.push(`split_group_invalid:${group.id}`);
                return;
            }
            const source = state.contracts.get(outResolved.key);
            const outgoing = _number(leg.contracts);
            const incoming = _number(leg.splitToContracts);
            if (!source || sources.has(outResolved.key)
                || Math.abs(source.contracts + outgoing) > SHARE_EPSILON
                || Math.abs(incoming + outgoing * ratio) > SHARE_EPSILON) {
                state.warnings.push(`split_leg_mismatch:${outResolved.key}`);
            }
            sources.add(outResolved.key);
            if (source) transfers.push({ source, outgoing, incoming, into, inResolved });
        });
        state.contracts.forEach((contractState, key) => {
            if (Math.abs(contractState.contracts) <= EPSILON) return;
            if ((contractState.splitEpoch || 0) !== preEpoch) return;
            if (contractState.expiry && contractState.expiry < expiryFloor) return;
            if (!sources.has(key)) state.warnings.push(`split_series_unconverted:${key}`);
        });
        const moved = transfers.map((transfer) => {
            const prior = transfer.source.contracts;
            const fraction = Math.abs(prior) > EPSILON
                ? Math.min(1, Math.abs(transfer.outgoing) / Math.abs(prior)) : 0;
            return {
                transfer,
                premium: transfer.source.openPremium * fraction,
                shortPremium: transfer.source.openShortPremium * fraction,
            };
        });
        moved.forEach(({ transfer, premium, shortPremium }) => {
            transfer.source.contracts = _round(transfer.source.contracts + transfer.outgoing, 6);
            transfer.source.openPremium -= premium;
            transfer.source.openShortPremium -= shortPremium;
        });
        moved.forEach(({ transfer, premium, shortPremium }) => {
            const key = transfer.inResolved.key;
            const target = state.contracts.get(key)
                || _contractState(transfer.into, transfer.inResolved);
            state.contracts.set(key, target);
            _trackIdentity(target, transfer.into);
            target.contracts = _round(target.contracts + transfer.incoming, 6);
            target.openPremium += premium;
            target.openShortPremium += shortPremium;
        });
        return _round(state.shares - before, 6);
    }

    /**
     * Draft one standard n:1 split group for an account from its ledger.
     *
     * The ledger is replayed up to the open of `tradeDate` (the split
     * applies before that day's fills). Every option series still live on
     * that date becomes one option_split row: the whole position moves,
     * contracts times n in the same direction, strike divided by n in
     * integer cents rounded half up. A series whose class, deliverable,
     * strike or identity is not provably standard is a problem, never a
     * guessed conversion. Nothing is written: the page previews the draft
     * and the store re-proves it.
     *
     * options: { account, tradeDate, ratio, ruleRef, underlying,
     *            defaultSharesPerContract }
     */
    function planSplitGroup(events, options) {
        const opts = options || {};
        const account = String(opts.account || '');
        const tradeDate = String(opts.tradeDate || '');
        const ratio = Number(opts.ratio);
        const ruleRef = String(opts.ruleRef || '').trim();
        const underlying = _upper(opts.underlying);
        const perContract = Number(opts.defaultSharesPerContract) || 100;
        const problems = [];
        const notices = [];
        if (!account) problems.push({ code: 'account_required' });
        if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) problems.push({ code: 'date_invalid' });
        if (!isStandardSplitRatio(ratio)) problems.push({ code: 'ratio_invalid', ratio: opts.ratio });
        if (!ruleRef) problems.push({ code: 'rule_ref_required' });
        if (!underlying) problems.push({ code: 'underlying_required' });
        if (problems.length) return { header: null, legs: [], problems, notices };

        const live = (Array.isArray(events) ? events : []).filter(
            (event) => event && !event.voidedAtUtc && event.includeInCost !== false);
        if (live.some((event) => event.kind === 'split' && event.tradeDate === tradeDate
            && (!event.account || String(event.account) === account))) {
            problems.push({ code: 'split_already_recorded', tradeDate });
        }
        const ledger = computeLedger(
            live.filter((event) => String(event.tradeDate || '') < tradeDate),
            { accounts: [account] });
        const summary = ledger.perAccount[account];
        const sharesBefore = summary ? _number(summary.shares) : 0;
        const expiryFloor = _dateDigits(tradeDate);
        const targets = new Set();
        const legs = [];
        (ledger.openOptions || []).forEach((option) => {
            if (String(option.account) !== account) return;
            const series = { key: option.key, right: option.right, strike: option.strike,
                expiry: option.expiry, contracts: option.contracts };
            if (option.expiry && option.expiry < expiryFloor) {
                notices.push(Object.assign({ code: 'expired_unrecorded' }, series));
                return;
            }
            if (option.identityConflict || (option.identities || []).length > 1) {
                problems.push(Object.assign({ code: 'identity_ambiguous' }, series));
                return;
            }
            const localSymbol = option.localSymbol || '';
            const root = optionRoot(localSymbol);
            if (localSymbol && root !== underlying) {
                problems.push(Object.assign({ code: 'non_standard_class', root }, series));
                return;
            }
            if (_number(option.sharesPerContract) !== perContract) {
                problems.push(Object.assign({ code: 'non_standard_deliverable',
                    sharesPerContract: option.sharesPerContract }, series));
                return;
            }
            const adjusted = splitStrike(option.strike, ratio);
            if (!adjusted) {
                problems.push(Object.assign({ code: 'strike_not_whole_cent' }, series));
                return;
            }
            const target = `${option.right}|${adjusted.toCents}|${option.expiry}`;
            if (targets.has(target)) {
                problems.push(Object.assign({ code: 'destination_collision',
                    toStrike: adjusted.toStrike }, series));
                return;
            }
            targets.add(target);
            legs.push({
                kind: 'option_split',
                tradeDate,
                account,
                right: option.right,
                strike: option.strike,
                expiry: option.expiry,
                sharesPerContract: option.sharesPerContract,
                conId: option.conId,
                localSymbol: localSymbol || null,
                contracts: _round(-option.contracts, 6),
                splitRatio: ratio,
                splitToStrike: adjusted.toStrike,
                splitToContracts: _round(option.contracts * ratio, 6),
                splitToConId: null,
                splitToLocalSymbol: null,
                splitStandardConfirmed: false,
                cashAmount: 0,
                fees: 0,
                // Preview only; the store ignores these.
                seriesKey: option.key,
                needsStandardConfirmation: !localSymbol,
                carriedPremium: option.openPremium,
                carriedShortPremium: option.openShortPremium,
            });
        });
        return {
            header: {
                kind: 'split', tradeDate, account, splitRatio: ratio,
                splitRuleRef: ruleRef, splitRounding: 'half_up_cent',
                cashAmount: 0, fees: 0,
            },
            legs,
            problems,
            notices,
            sharesBefore,
            sharesAfter: _round(sharesBefore * ratio, 6),
        };
    }

    function _applySplit(targets, event) {
        const ratio = _number(event.splitRatio);
        if (!(ratio > 0)) {
            targets.forEach((target) => target.warnings.push('split_ratio_invalid'));
            return 0;
        }
        let delta = 0;
        targets.forEach((target) => {
            const before = target.shares;
            target.shares = _round(before * ratio, 6);
            delta += target.shares - before;
            target.contracts.forEach((contractState, key) => {
                if (Math.abs(contractState.contracts) > EPSILON) {
                    target.warnings.push(`split_crosses_open_option:${key}`);
                }
            });
        });
        return _round(delta, 6);
    }

    /**
     * Whether a row states what was already held instead of how it was traded:
     * an opening balance, an importer's opening stub, or an adopted TWS
     * snapshot. Its cash is the position's cost, so the position is complete,
     * but whatever settled before it - premium, realized P/L, dividends,
     * fees - never reached this book.
     */
    function _isOpeningRecord(event) {
        return event.kind === 'opening_balance'
            || ['prior_open', 'prior_basis', 'tws_snapshot'].indexOf(event.tag) >= 0;
    }

    /** Apply one event to one account; returns its share delta. */
    function _applyEventToAccount(state, event, realizations, identityResolution) {
        const kind = event.kind;
        if (_isOpeningRecord(event)) {
            const date = String(event.tradeDate || '');
            if (date > state.openingRecordDate) state.openingRecordDate = date;
        }
        const cash = _number(event.cashAmount);
        const fees = _number(event.fees);
        const shares = _number(event.shares);
        const price = _finiteOrNull(event.price);
        const strike = _finiteOrNull(event.strike);
        const contracts = _number(event.contracts);

        if (kind === 'split') {
            state.netCash = _round(state.netCash + cash, 6);
            state.fees = _round(state.fees + fees, 6);
            return _applySplit([state], event);
        }

        if (kind === 'dividend') {
            state.netCash = _round(state.netCash + cash, 6);
            state.fees = _round(state.fees + fees, 6);
            state.dividends = _round(state.dividends + cash, 6);
            return 0;
        }
        if (kind === 'fee' || kind === 'manual_adjust') {
            state.netCash = _round(state.netCash + cash, 6);
            state.fees = _round(state.fees + fees, 6);
            if (kind === 'fee' && DIVIDEND_WITHHOLDING_TAGS.indexOf(event.tag) >= 0) {
                state.dividendWithholding = _round(state.dividendWithholding + cash, 6);
                state.withholdingFees = _round(state.withholdingFees + fees, 6);
            }
            return 0;
        }

        if (OPTION_KINDS.indexOf(kind) >= 0) {
            const resolved = identityResolution.get(event) || {
                structuralKey: contractKey(event),
                identity: '',
                key: contractKey(event),
                ambiguous: false,
                groupConflict: false,
            };
            const key = resolved.key;
            const contractState = state.contracts.get(key)
                || _contractState(event, resolved);
            state.contracts.set(key, contractState);
            _trackIdentity(contractState, event);
            if (resolved.groupConflict
                && !state.identityWarnings.has(resolved.structuralKey)) {
                state.identityWarnings.add(resolved.structuralKey);
                state.warnings.push(
                    `contract_identity_conflict:${resolved.structuralKey}`);
            }
            if (contractState.identityConflict
                && !state.identityWarnings.has(key)) {
                state.identityWarnings.add(key);
                state.warnings.push(`contract_identity_ambiguous:${key}`);
            }
            if (event.tag === 'prior_open') {
                const warning = `unknown_prior_open:${key}`;
                if (state.warnings.indexOf(warning) < 0) state.warnings.push(warning);
                state.costIncomplete = true;
            }
            if (kind === 'option_trade' && event.tag === 'ibkr_open'
                && _ibkrOpenOpposes(contractState.contracts, contracts)) {
                state.warnings.push(`ibkr_open_opposes_existing:${key}`);
                return null;
            }

            if (kind === 'option_trade' && event.tag === 'ibkr_close_open'
                && _ibkrCloseOpenInvalid(contractState.contracts, contracts)) {
                state.warnings.push(`ibkr_close_open_invalid:${key}`);
                return null;
            }
            const mandatoryClose = _isClosingOptionEvent(event);
            if (mandatoryClose && _closeOverdraws(contractState.contracts, contracts)) {
                state.warnings.push(`closes_more_than_open:${key}`);
                // See the FUT path above: a close that has no matching open
                // lot is incomplete history, not a new inverse position.
                return null;
            }
            state.netCash = _round(state.netCash + cash, 6);
            state.fees = _round(state.fees + fees, 6);
            const premiumCash = kind === 'option_trade' ? cash : 0;
            if (kind === 'option_trade') {
                state.optionPremiumNet = _round(state.optionPremiumNet + cash, 6);
            }
            const premiumResult = _applyContractRow(
                contractState, contracts, premiumCash);
            const realizedThisRow = premiumResult.realized;
            if (realizations && Math.abs(realizedThisRow) > EPSILON) {
                realizations.push({
                    tradeDate: String(event.tradeDate || ''),
                    account: String(event.account || ''),
                    key,
                    amount: _round(realizedThisRow, 6),
                    shortAmount: _round(premiumResult.shortRealized, 6),
                });
            }

            if (kind === 'option_assignment' || kind === 'option_exercise') {
                _applyDelivery(state, event, shares, strike, fees, realizedThisRow);
                return shares;
            }
            return 0;
        }

        if (kind === 'opening_balance' || kind === 'share_trade') {
            state.netCash = _round(state.netCash + cash, 6);
            state.fees = _round(state.fees + fees, 6);
            const effective = price === null ? 0 : price;
            _recordShareFlow(state, shares, effective, fees);
            _applyShareLot(state, shares, effective, fees, 'stock');
            _applyShareLot(state, shares, effective, fees, 'tax');
            state.shares = _round(state.shares + shares, 6);
            return shares;
        }
        return 0;
    }

    /**
     * Share delivery from an assignment or an exercise.
     *
     * The stock lens carries the shares at the strike, which is what a
     * broker's average-cost column shows. The tax lens rolls the contract's
     * premium into the basis instead: one rule covers all four cases,
     * because acquiring subtracts the per-share premium and disposing adds
     * it, and a long contract's premium is already negative.
     */
    function _applyDelivery(state, event, shares, strike, fees, realizedPremium) {
        const price = strike === null ? 0 : strike;
        const perContract = Math.abs(_number(event.sharesPerContract)) || 0;
        const closedShares = Math.abs(_number(event.contracts)) * perContract;
        const premiumPerShare = closedShares > SHARE_EPSILON
            ? realizedPremium / closedShares
            : 0;
        const effectiveTaxPrice = shares > 0
            ? price - premiumPerShare
            : price + premiumPerShare;

        _recordShareFlow(state, shares, price, fees);
        _applyShareLot(state, shares, price, fees, 'stock');
        _applyShareLot(state, shares, effectiveTaxPrice, fees, 'tax');
        // The premium is inside the share basis now, so counting it again as
        // option income would double it.
        state.taxRealizedPremium = _round(state.taxRealizedPremium - realizedPremium, 6);
        state.shares = _round(state.shares + shares, 6);
    }

    function _recordShareFlow(state, shares, price, fees) {
        if (shares > 0) {
            state.shareAcquisitionCost = _round(
                state.shareAcquisitionCost + shares * price + fees, 6);
        } else if (shares < 0) {
            state.shareDisposalProceeds = _round(
                state.shareDisposalProceeds + Math.abs(shares) * price - fees, 6);
        }
    }

    function _collectOpenOptions(accounts) {
        const open = [];
        accounts.forEach((state, account) => {
            state.contracts.forEach((contractState, key) => {
                if (Math.abs(contractState.contracts) <= EPSILON) return;
                open.push({
                    key,
                    structuralKey: contractState.structuralKey,
                    identity: contractState.identity,
                    account,
                    right: contractState.right,
                    strike: contractState.strike,
                    expiry: contractState.expiry,
                    sharesPerContract: contractState.sharesPerContract,
                    contracts: _round(contractState.contracts, 6),
                    openPremium: _round(contractState.openPremium, 6),
                    openShortPremium: _round(contractState.openShortPremium, 6),
                    identities: (contractState.conIds.size
                        ? Array.from(contractState.conIds).map((id) => `con:${id}`)
                        : Array.from(contractState.localSymbols)).sort(),
                    conId: contractState.conIds.size === 1
                        ? Array.from(contractState.conIds)[0] : null,
                    localSymbol: contractState.localSymbols.size === 1
                        ? Array.from(contractState.localSymbols)[0] : '',
                    identityConflict: contractState.identityConflict === true,
                });
            });
        });
        return open.sort((left, right) => (left.key < right.key ? -1 : 1));
    }

    /** Read-only maturity distribution of premium attached to open shorts.
     * Use the replay engine's remaining allocation (including opening fees),
     * not original trade proceeds or current AvgCost. Expiry dates alone do
     * not settle a position: even a past expiry stays here until recorded.
     */
    function openShortPremiumByExpiry(ledger) {
        const groups = new Map();
        ((ledger && ledger.openOptions) || []).forEach((option) => {
            if (!(option.contracts < -EPSILON)) return;
            const expiry = option.expiry || '';
            if (!groups.has(expiry)) {
                groups.set(expiry, {
                    expiry, putContracts: 0, callContracts: 0,
                    putPremium: 0, callPremium: 0,
                });
            }
            const row = groups.get(expiry);
            const side = option.right === 'P' ? 'put' : 'call';
            row[`${side}Contracts`] += Math.abs(option.contracts);
            row[`${side}Premium`] += option.openShortPremium;
        });
        const rows = Array.from(groups.values()).sort((a, b) =>
            (a.expiry || '99999999').localeCompare(b.expiry || '99999999'));
        let totalPremium = 0;
        let totalContracts = 0;
        rows.forEach((row) => {
            ['putContracts', 'callContracts', 'putPremium', 'callPremium']
                .forEach((key) => { row[key] = _round(row[key], 6); });
            row.totalPremium = _round(row.putPremium + row.callPremium, 6);
            totalPremium = _round(totalPremium + row.totalPremium, 6);
            totalContracts = _round(totalContracts + row.putContracts + row.callContracts, 6);
            row.cumulativePremium = totalPremium;
        });
        return { rows, totalPremium, totalContracts };
    }

    function _finalizeAccount(state, opts) {
        let realizedPremium = 0;
        let openPremium = 0;
        let realizedShortPremium = 0;
        let openShortPremium = 0;
        state.contracts.forEach((contractState) => {
            realizedPremium += contractState.realizedPremium;
            openPremium += contractState.openPremium;
            realizedShortPremium += contractState.realizedShortPremium;
            openShortPremium += contractState.openShortPremium;
        });
        // A negative balance is a supported final position, not an error in
        // the event that happened to cross zero first.  Settlement imports
        // often give every expiry/assignment row the same broker timestamp;
        // their arbitrary sequence must not leave a historical short warning
        // after later rows in that batch restore a long balance.
        if (state.shares < -SHARE_EPSILON
            && state.warnings.indexOf('net_short_shares') < 0) {
            state.warnings.push('net_short_shares');
        }
        const summary = {
            account: state.account,
            shares: _round(state.shares, 6),
            netCash: _round(state.netCash, 6),
            netCashOut: _round(-state.netCash, 6),
            optionPremiumNet: _round(state.optionPremiumNet, 6),
            realizedPremium: _round(realizedPremium, 6),
            openPremium: _round(openPremium, 6),
            realizedShortPremium: _round(realizedShortPremium, 6),
            openShortPremium: _round(openShortPremium, 6),
            shortOptionPremiumNet: _round(
                realizedShortPremium + openShortPremium, 6),
            shareAcquisitionCost: _round(state.shareAcquisitionCost, 6),
            shareDisposalProceeds: _round(state.shareDisposalProceeds, 6),
            dividends: _round(state.dividends, 6),
            // Signed cash: withholding is negative, a refund positive.
            dividendWithholding: _round(state.dividendWithholding, 6),
            netDividends: _round(state.dividends + state.dividendWithholding, 6),
            // The part of `fees` that is dividend withholding, so a fee view
            // that shows after-tax dividends does not subtract it twice.
            withholdingFees: _round(state.withholdingFees, 6),
            fees: _round(state.fees, 6),
            stockAvgCost: null,
            stockRealizedPnl: _round(state.stockRealized, 6),
            taxAvgCost: null,
            taxRealizedPnl: _round(state.taxRealized, 6),
            taxRealizedPremium: _round(state.taxRealizedPremium + realizedPremium, 6),
            warnings: state.warnings.slice(),
            costIncomplete: state.costIncomplete === true,
            // The latest date on which this book was told what was held
            // rather than how it got there; '' when every row is a real
            // movement. History up to and including it is incomplete, so a
            // zero here means "none recorded", never "none happened".
            // Separate from costIncomplete: the held cost itself is known.
            openingRecordDate: state.openingRecordDate,
        };
        if (Math.abs(summary.shares) > SHARE_EPSILON) {
            summary.stockAvgCost = _round(state.stockBasis / state.shares, 6);
            summary.taxAvgCost = _round(state.taxBasis / state.shares, 6);
        }
        _attachCostLenses(summary, opts);
        return summary;
    }

    function _combineAccounts(summaries, opts) {
        const combined = {
            account: '',
            shares: 0,
            netCash: 0,
            netCashOut: 0,
            optionPremiumNet: 0,
            realizedPremium: 0,
            openPremium: 0,
            realizedShortPremium: 0,
            openShortPremium: 0,
            shortOptionPremiumNet: 0,
            shareAcquisitionCost: 0,
            shareDisposalProceeds: 0,
            dividends: 0,
            dividendWithholding: 0,
            netDividends: 0,
            withholdingFees: 0,
            fees: 0,
            stockAvgCost: null,
            stockRealizedPnl: 0,
            taxAvgCost: null,
            taxRealizedPnl: 0,
            taxRealizedPremium: 0,
            warnings: [],
            costIncomplete: false,
            openingRecordDate: '',
        };
        let stockBasis = 0;
        let taxBasis = 0;
        summaries.forEach((summary) => {
            combined.shares = _round(combined.shares + summary.shares, 6);
            combined.netCash = _round(combined.netCash + summary.netCash, 6);
            combined.optionPremiumNet = _round(
                combined.optionPremiumNet + summary.optionPremiumNet, 6);
            combined.realizedPremium = _round(
                combined.realizedPremium + summary.realizedPremium, 6);
            combined.openPremium = _round(combined.openPremium + summary.openPremium, 6);
            combined.realizedShortPremium = _round(
                combined.realizedShortPremium + summary.realizedShortPremium, 6);
            combined.openShortPremium = _round(
                combined.openShortPremium + summary.openShortPremium, 6);
            combined.shortOptionPremiumNet = _round(
                combined.shortOptionPremiumNet + summary.shortOptionPremiumNet, 6);
            combined.shareAcquisitionCost = _round(
                combined.shareAcquisitionCost + summary.shareAcquisitionCost, 6);
            combined.shareDisposalProceeds = _round(
                combined.shareDisposalProceeds + summary.shareDisposalProceeds, 6);
            combined.dividends = _round(combined.dividends + summary.dividends, 6);
            combined.dividendWithholding = _round(
                combined.dividendWithholding + summary.dividendWithholding, 6);
            combined.netDividends = _round(combined.netDividends + summary.netDividends, 6);
            combined.withholdingFees = _round(
                combined.withholdingFees + summary.withholdingFees, 6);
            combined.fees = _round(combined.fees + summary.fees, 6);
            combined.stockRealizedPnl = _round(
                combined.stockRealizedPnl + summary.stockRealizedPnl, 6);
            combined.taxRealizedPnl = _round(
                combined.taxRealizedPnl + summary.taxRealizedPnl, 6);
            combined.taxRealizedPremium = _round(
                combined.taxRealizedPremium + summary.taxRealizedPremium, 6);
            combined.warnings = combined.warnings.concat(summary.warnings);
            if (summary.costIncomplete) combined.costIncomplete = true;
            if (summary.openingRecordDate > combined.openingRecordDate) {
                combined.openingRecordDate = summary.openingRecordDate;
            }
            if (summary.stockAvgCost !== null) {
                stockBasis += summary.stockAvgCost * summary.shares;
            }
            if (summary.taxAvgCost !== null) {
                taxBasis += summary.taxAvgCost * summary.shares;
            }
        });
        combined.netCashOut = _round(-combined.netCash, 6);
        if (Math.abs(combined.shares) > SHARE_EPSILON) {
            combined.stockAvgCost = _round(stockBasis / combined.shares, 6);
            combined.taxAvgCost = _round(taxBasis / combined.shares, 6);
        }
        _attachCostLenses(combined, opts);
        return combined;
    }

    /**
     * The three lenses, all off the same stored cash.
     *
     * Long Call / Put cash remains in the audit ledger but is deliberately
     * excluded from both underlying-cost lenses. `blendedCost` counts only
     * Short premium whose obligation has ended; `blendedCostIfExpired`
     * additionally assumes every currently-open Short contract expires
     * worthless. Long protection/convexity is valued separately by What If.
     * Both may be negative, and a negative number means the position has
     * already returned more cash than it consumed - it is a result, not an
     * error, and callers must render it as one.
     */
    function _attachCostLenses(summary, opts) {
        const options = opts || {};
        const shares = summary.shares;
        const hasShares = Math.abs(shares) > SHARE_EPSILON;
        const optionPremiumNet = _number(summary.optionPremiumNet);
        const shortOptionPremiumNet = _number(summary.shortOptionPremiumNet);
        const costNetCash = _round(
            summary.netCash - optionPremiumNet + shortOptionPremiumNet, 6);
        const costNetCashOut = _round(-costNetCash, 6);
        const conservativeCashOut = _round(
            costNetCashOut + _number(summary.openShortPremium), 6);

        summary.hasShares = hasShares;
        summary.isShort = shares < -SHARE_EPSILON;
        summary.costNetCash = costNetCash;
        summary.costNetCashOut = costNetCashOut;
        summary.excludedLongOptionCash = _round(
            optionPremiumNet - shortOptionPremiumNet, 6);
        summary.conservativeNetCashOut = conservativeCashOut;
        summary.blendedCost = hasShares ? _round(conservativeCashOut / shares, 6) : null;
        summary.blendedCostIfExpired = hasShares
            ? _round(costNetCashOut / shares, 6)
            : null;
        summary.breakEvenPrice = summary.blendedCost;
        summary.lifetimeNetCash = summary.netCash;

        const reference = _finiteOrNull(options.referencePrice);
        summary.referencePrice = reference;
        summary.liquidationValue = reference !== null ? _round(shares * reference, 6) : null;
        summary.lifetimeNetIfLiquidated = reference !== null
            ? _round(shares * reference + costNetCash, 6)
            : null;
        summary.unrealizedStockPnl = (reference !== null && summary.stockAvgCost !== null)
            ? _round((reference - summary.stockAvgCost) * shares, 6)
            : null;
    }

    /**
     * Render one lens for display, naming the cases a bare number hides.
     *
     * A zero-share ledger has no per-share cost at all - what it has is a
     * cumulative signed cash balance - and a negative cost on a long position
     * means the money is already back. Both need a label, not a number.
     */
    function summarizeCost(summary, mode) {
        const basisMode = BASIS_MODES.indexOf(mode) >= 0 ? mode : 'net_cash';
        // EVERY path reports this. A closed-out book still shows cumulative
        // net cash at the top of the page, and that figure is just as
        // wrong as a per-share cost when a premium-less stub is behind it -
        // which is exactly the shape a fully-closed prior position leaves.
        const incomplete = Boolean(summary && summary.costIncomplete === true);
        if (!summary) {
            return {
                available: false, state: 'no_data', value: null,
                mode: basisMode, costIncomplete: false,
            };
        }
        if (!summary.hasShares) {
            return {
                available: false,
                state: 'no_shares',
                value: null,
                mode: basisMode,
                lifetimeNetCash: summary.lifetimeNetCash,
                costIncomplete: incomplete,
            };
        }
        let value;
        if (basisMode === 'stock_only') value = summary.stockAvgCost;
        else if (basisMode === 'tax_adjusted') value = summary.taxAvgCost;
        else value = summary.blendedCost;

        if (value === null || value === undefined) {
            return {
                available: false, state: 'no_data', value: null,
                mode: basisMode, costIncomplete: incomplete,
            };
        }
        let state = 'normal';
        if (summary.isShort) state = 'short';
        else if (value < 0) state = 'recovered';
        return {
            available: true,
            state,
            value,
            mode: basisMode,
            shares: summary.shares,
            // True when a premium-less prior_open stub is still in the book:
            // the figure is arithmetically consistent but not the real
            // blended cost, and callers must say so where they show it.
            costIncomplete: incomplete,
        };
    }

    /**
     * Settle currently-open stock options through an optional expiry cutoff
     * against one hypothetical underlying expiry price, then replay the ledger
     * with those synthetic settlement rows.  Later expiries remain open. This
     * is a read-only scenario: the returned rows are never persisted, and
     * existing shares are never sold.
     *
     * Calls finish ITM above strike and puts below strike.  A short ITM
     * contract is assigned, a long ITM contract is exercised, and every OTM
     * or exactly-ATM contract expires.  Settlement fees and option time value
     * are deliberately zero because this is an expiry outcome, not a quote.
     */
    function computeOptionSettlementScenario(events, scenarioPrice, options) {
        const price = _finiteOrNull(scenarioPrice);
        const opts = Object.assign({}, options || {}, { referencePrice: price });
        const throughExpiry = _dateDigits(opts.throughExpiry).slice(0, 8);
        const baseLedger = computeLedger(events, opts);
        if (price === null || price < 0) {
            return {
                available: false,
                reason: 'invalid_price',
                price,
                baseLedger,
                ledger: null,
                settlementEvents: [],
                unresolvedOptions: [],
                deferredOptions: [],
                throughExpiry,
            };
        }

        const settlementEvents = [];
        const unresolvedOptions = [];
        const deferredOptions = [];
        const outcomes = [];
        let assignedContracts = 0;
        let exercisedContracts = 0;
        let expiredContracts = 0;
        let assignedShares = 0;
        let exercisedShares = 0;
        let settlementCash = 0;
        let shortPutContracts = 0;
        let shortPutAssignedContracts = 0;
        let shortPutExpiredContracts = 0;
        let shortPutAssignedShares = 0;
        let shortPutAssignmentCash = 0;

        (baseLedger.openOptions || []).forEach((position, index) => {
            const right = _upper(position.right).slice(0, 1);
            const strike = _finiteOrNull(position.strike);
            const expiry = _dateDigits(position.expiry).slice(0, 8);
            const perContract = Math.abs(_number(position.sharesPerContract));
            const openContracts = _number(position.contracts);
            if (throughExpiry && expiry && expiry > throughExpiry) {
                deferredOptions.push(position);
                return;
            }
            if ((right !== 'P' && right !== 'C') || strike === null
                || !perContract || Math.abs(openContracts) <= EPSILON
                || position.identityConflict || (throughExpiry && !expiry)) {
                unresolvedOptions.push(position);
                return;
            }
            const short = openContracts < 0;
            const contractCount = Math.abs(openContracts);
            const itm = right === 'P' ? price < strike : price > strike;
            const kind = itm
                ? (short ? 'option_assignment' : 'option_exercise')
                : 'option_expiry';
            const closingContracts = -openContracts;
            const shares = itm
                ? deliveredShares(kind, right, closingContracts, perContract) : 0;
            const event = {
                seq: 900000000 + index,
                kind,
                tradeDate: '9999-12-31',
                brokerTimestamp: `9999-12-31T23:59:${String(index % 60).padStart(2, '0')}`,
                account: position.account,
                right,
                strike,
                expiry,
                contracts: closingContracts,
                sharesPerContract: perContract,
                shares,
                price: strike,
                fees: 0,
                cashAmount: 0,
                includeInCost: true,
                source: 'what_if',
                tag: 'what_if_settlement',
                conId: position.conId,
                localSymbol: position.localSymbol || '',
            };
            event.cashAmount = deriveCashAmount(event);
            settlementEvents.push(event);
            outcomes.push({
                account: position.account,
                right,
                strike,
                expiry,
                contracts: contractCount,
                side: short ? 'short' : 'long',
                outcome: kind,
                shares,
                cashAmount: event.cashAmount,
            });
            settlementCash = _round(settlementCash + _number(event.cashAmount), 6);
            if (kind === 'option_assignment') {
                assignedContracts = _round(assignedContracts + contractCount, 6);
                assignedShares = _round(assignedShares + shares, 6);
            } else if (kind === 'option_exercise') {
                exercisedContracts = _round(exercisedContracts + contractCount, 6);
                exercisedShares = _round(exercisedShares + shares, 6);
            } else {
                expiredContracts = _round(expiredContracts + contractCount, 6);
            }
            if (short && right === 'P') {
                shortPutContracts = _round(shortPutContracts + contractCount, 6);
                if (kind === 'option_assignment') {
                    shortPutAssignedContracts = _round(
                        shortPutAssignedContracts + contractCount, 6);
                    shortPutAssignedShares = _round(shortPutAssignedShares + shares, 6);
                    shortPutAssignmentCash = _round(
                        shortPutAssignmentCash + _number(event.cashAmount), 6);
                } else {
                    shortPutExpiredContracts = _round(
                        shortPutExpiredContracts + contractCount, 6);
                }
            }
        });

        const ledger = computeLedger(
            (Array.isArray(events) ? events : []).concat(settlementEvents), opts);
        return {
            available: unresolvedOptions.length === 0,
            reason: unresolvedOptions.length ? 'unresolved_options' : '',
            price,
            baseLedger,
            ledger,
            settlementEvents,
            unresolvedOptions,
            deferredOptions,
            throughExpiry,
            outcomes,
            assignedContracts,
            exercisedContracts,
            expiredContracts,
            assignedShares,
            exercisedShares,
            settlementCash,
            shortPutContracts,
            shortPutAssignedContracts,
            shortPutExpiredContracts,
            shortPutAssignedShares,
            shortPutAssignmentCash,
        };
    }

    // ------------------------------------------------------------------
    // Reconciliation against a TWS position snapshot
    // ------------------------------------------------------------------

    function _positionKey(item, fallbackMultiplier) {
        return contractKey({
            account: item.account,
            right: item.right,
            strike: item.strike,
            expiry: item.expDate || item.expiry,
            sharesPerContract: Math.abs(_number(item.multiplier)) || fallbackMultiplier,
        });
    }

    function _filterPositions(positions, symbol) {
        const wanted = _upper(symbol);
        const allowed = new Set(['STK', 'OPT']);
        return (Array.isArray(positions) ? positions : []).filter((item) => (
            item && _upper(item.symbol) === wanted
            && allowed.has(_upper(item.secType))
        ));
    }

    /**
     * TWS-style position order: account, cash underlying, then contracts by
     * nearest expiry. Calls precede puts at one expiry and strikes ascend.
     * Labels are accepted as a fallback so the CSV-only preview can use the
     * exact same ordering without adding display-only fields to its rows.
     */
    function sortPositionRows(items) {
        function labelParts(row) {
            const label = String((row || {}).label || '').toUpperCase();
            const match = label.match(/(?:^|\s)(\d{8})\s+([CP])(-?\d+(?:\.\d+)?)/);
            return match ? { expiry: match[1], right: match[2], strike: Number(match[3]) }
                : { expiry: '', right: '', strike: null };
        }
        function fields(row) {
            const fallback = labelParts(row);
            const expiry = _dateDigits((row || {}).expiry).slice(0, 8)
                || fallback.expiry || '99999999';
            const right = _upper((row || {}).right).slice(0, 1) || fallback.right;
            const strike = _finiteOrNull((row || {}).strike);
            return {
                expiry,
                rightRank: right === 'C' ? 1 : (right === 'P' ? 2 : 9),
                strike: strike === null ? fallback.strike : strike,
            };
        }
        const kindRank = { shares: 1, option: 3 };
        return (Array.isArray(items) ? items : []).slice().sort((left, right) => {
            const accountOrder = String((left || {}).account || '').localeCompare(
                String((right || {}).account || ''));
            if (accountOrder) return accountOrder;
            const kindOrder = (kindRank[(left || {}).kind] || 9)
                - (kindRank[(right || {}).kind] || 9);
            if (kindOrder) return kindOrder;
            const leftFields = fields(left);
            const rightFields = fields(right);
            if (leftFields.expiry !== rightFields.expiry) {
                return leftFields.expiry < rightFields.expiry ? -1 : 1;
            }
            if (leftFields.rightRank !== rightFields.rightRank) {
                return leftFields.rightRank - rightFields.rightRank;
            }
            if (leftFields.strike !== null && rightFields.strike !== null
                && leftFields.strike !== rightFields.strike) {
                return leftFields.strike - rightFields.strike;
            }
            return String((left || {}).label || '').localeCompare(
                String((right || {}).label || ''));
        });
    }

    /** Compare current quantities only; a TWS snapshot is not trade history. */
    function buildReconciliation(input) {
        const args = input || {};
        _refuseFutures(args.secType);
        const ledger = args.ledger || { perAccount: {}, openOptions: [] };
        const symbol = _upper(args.symbol);
        const today = String(args.today || '');
        const positions = _filterPositions(args.positions, symbol);
        const defaultSharesPerContract = _number(args.defaultSharesPerContract) || 100;

        const twsShares = new Map();
        const twsShareAvgCost = new Map();
        const twsOptionItems = [];
        const seenAccounts = new Set();
        positions.forEach((item) => {
            const account = String(item.account || '');
            seenAccounts.add(account);
            if (_upper(item.secType) === 'STK') {
                twsShares.set(account, _number(twsShares.get(account)) + _number(item.position));
                const avgCost = _finiteOrNull(item.avgCostPerUnit);
                if (avgCost !== null && avgCost > 0) twsShareAvgCost.set(account, avgCost);
                return;
            }
            twsOptionItems.push({
                account,
                right: _upper(item.right).slice(0, 1),
                strike: _finiteOrNull(item.strike),
                expiry: _dateDigits(item.expDate || item.expiry).slice(0, 8),
                contracts: _number(item.position),
                sharesPerContract: Math.abs(_number(item.multiplier)) || defaultSharesPerContract,
                localSymbol: item.localSymbol || '',
                conId: item.conId === undefined ? null : item.conId,
                twsAvgCost: _finiteOrNull(item.avgCostPerUnit),
            });
        });

        const ledgerAccounts = Object.keys(ledger.perAccount || {});
        ledgerAccounts.forEach((account) => seenAccounts.add(account));
        const accounts = Array.from(seenAccounts).sort();

        const shareGap = new Map();
        const rows = [];
        accounts.forEach((account) => {
            const summary = (ledger.perAccount || {})[account];
            const ledgerShares = summary ? _number(summary.shares) : 0;
            const actualShares = _number(twsShares.get(account));
            const gap = _round(actualShares - ledgerShares, 6);
            shareGap.set(account, gap);
            rows.push({
                kind: 'shares',
                account,
                label: `${symbol} shares`,
                ledger: ledgerShares,
                tws: actualShares,
                difference: gap,
                status: Math.abs(gap) <= SHARE_EPSILON ? 'match' : 'quantity_mismatch',
                suggestion: null,
                confidence: null,
                twsAvgCost: twsShareAvgCost.get(account) || null,
            });
        });

        const ledgerOptionItems = Array.isArray(ledger.openOptions)
            ? ledger.openOptions : [];
        const identityResolution = _buildIdentityResolution(
            ledgerOptionItems.concat(twsOptionItems)).byItem;
        function aggregateOptions(items) {
            const aggregated = new Map();
            items.forEach((item) => {
                const resolved = identityResolution.get(item) || {
                    key: item.key || _positionKey(item, defaultSharesPerContract),
                    structuralKey: contractKey(item),
                    identity: '',
                    ambiguous: false,
                };
                const previous = aggregated.get(resolved.key);
                const itemTwsAvgCost = _finiteOrNull(item.twsAvgCost);
                const identities = new Set(previous ? previous.identities : []);
                if (item.conId !== null && item.conId !== undefined && item.conId !== '') {
                    identities.add(`con:${item.conId}`);
                } else if (item.localSymbol) {
                    identities.add(_upper(item.localSymbol));
                }
                aggregated.set(resolved.key, {
                    key: resolved.key,
                    structuralKey: resolved.structuralKey,
                    identity: resolved.identity,
                    account: item.account,
                    right: _upper(item.right).slice(0, 1),
                    strike: _finiteOrNull(item.strike),
                    expiry: _dateDigits(item.expiry || item.expDate).slice(0, 8),
                    contracts: _round(
                        _number(previous && previous.contracts)
                        + _number(item.contracts === undefined
                            ? item.position : item.contracts), 6),
                    sharesPerContract: Math.abs(_number(item.sharesPerContract
                        || item.multiplier)) || defaultSharesPerContract,
                    localSymbol: item.localSymbol || '',
                    conId: item.conId === undefined ? null : item.conId,
                    identities: Array.from(identities).sort(),
                    identityConflict: Boolean(
                        (previous && previous.identityConflict)
                        || item.identityConflict || resolved.ambiguous),
                    twsAvgCost: itemTwsAvgCost !== null && itemTwsAvgCost > 0
                        ? itemTwsAvgCost
                        : ((previous && previous.twsAvgCost) || null),
                });
            });
            return aggregated;
        }

        const openByKey = aggregateOptions(ledgerOptionItems);
        const twsOptions = aggregateOptions(twsOptionItems);

        const optionKeys = new Set([
            ...Array.from(openByKey.keys()),
            ...Array.from(twsOptions.keys()),
        ]);
        const optionRows = [];
        Array.from(optionKeys).sort().forEach((key) => {
            const ledgerOption = openByKey.get(key);
            const twsOption = twsOptions.get(key);
            const ledgerContracts = ledgerOption ? _number(ledgerOption.contracts) : 0;
            const actualContracts = twsOption ? _number(twsOption.contracts) : 0;
            const difference = _round(actualContracts - ledgerContracts, 6);
            const descriptor = ledgerOption || twsOption;
            const row = {
                kind: 'option',
                key,
                account: descriptor.account,
                label: _describeOption(symbol, descriptor),
                right: descriptor.right,
                strike: descriptor.strike,
                expiry: descriptor.expiry,
                sharesPerContract: (twsOption && twsOption.sharesPerContract)
                    || (ledgerOption && ledgerOption.sharesPerContract)
                    || defaultSharesPerContract,
                conId: (twsOption && twsOption.conId)
                    || (ledgerOption && ledgerOption.conId) || null,
                localSymbol: (twsOption && twsOption.localSymbol)
                    || (ledgerOption && ledgerOption.localSymbol) || '',
                ledger: ledgerContracts,
                tws: actualContracts,
                difference,
                status: 'match',
                suggestion: null,
                confidence: null,
                advice: '',
                twsAvgCost: (twsOption && twsOption.twsAvgCost) || null,
            };
            if (Math.abs(difference) > SHARE_EPSILON) {
                row.status = ledgerContracts === 0
                    ? 'tws_only'
                    : (actualContracts === 0 ? 'ledger_only' : 'quantity_mismatch');
            }
            if (ledgerOption && ledgerOption.identityConflict) {
                // This row had no uniquely resolvable broker identity, so an
                // equal structural quantity would only be a coincidence.
                row.status = 'identity_conflict';
                row.identities = ledgerOption.identities;
            }
            if (twsOption && twsOption.identityConflict) {
                row.status = 'identity_conflict';
                row.identities = twsOption.identities;
            }
            optionRows.push(row);
        });

        // TWS absence cannot distinguish expiry, exercise/assignment, and a
        // non-zero early close.  Even a matching share delta can be an
        // independent stock trade.  Report the correlation, but never turn
        // it into a historical cash event.
        optionRows.forEach((row) => {
            if (row.status === 'match' || row.status === 'identity_conflict') return;
            if (row.ledger === 0) {
                row.advice = row.twsAvgCost
                    ? '账本无该持仓；可人工采信 TWS 当前均价为基线。'
                    : 'TWS 有持仓但无均价；请导入 CSV 或手工录入。';
                return;
            }
            const closed = _round(row.ledger - row.tws, 6);
            if (Math.abs(closed) <= SHARE_EPSILON) return;
            const isReduction = Math.abs(row.tws) < Math.abs(row.ledger)
                && (Math.abs(row.tws) <= SHARE_EPSILON
                    || Math.sign(row.tws) === Math.sign(row.ledger));
            if (!isReduction) {
                row.advice = '持仓数量增加或反向；TWS 快照不能补出其历史'
                    + '成交，请导入 CSV 或手工录入。';
                return;
            }
            const deliveryKind = row.ledger < 0 ? 'option_assignment' : 'option_exercise';
            const implied = deliveredShares(
                deliveryKind, row.right, closed, row.sharesPerContract);
            const gap = _number(shareGap.get(row.account));
            const expiryDigits = _dateDigits(row.expiry);
            const todayDigits = _dateDigits(today);
            const expired = expiryDigits && todayDigits && expiryDigits < todayDigits;
            const possibleDelivery = Math.abs(gap) > SHARE_EPSILON
                && Math.sign(implied) === Math.sign(gap)
                && Math.abs(implied - gap) <= SHARE_EPSILON;
            if (possibleDelivery) {
                row.advice = '期权减少与股份差额可能来自交割，但 TWS '
                    + '快照不证明历史现金流；请导入 CSV 或手工核实。';
            } else if (expired) {
                row.advice = '已过到期日但 TWS 缺失不能证明零现金作废；'
                    + '也可能早已有偿平仓，请导入 CSV 或手工核实。';
            } else {
                row.advice = expiryDigits && todayDigits && expiryDigits === todayDigits
                    ? '今日到期但尚未确认结算；请检查 TWS 成交或稍后重拉。'
                    : '合约尚未到期；请检查 TWS 持仓或补录平仓成交。';
            }
        });

        // A current share difference is likewise not a historical trade.
        rows.forEach((row) => {
            if (row.kind !== 'shares') return;
            const remaining = _number(shareGap.get(row.account));
            row.unexplained = remaining;
            if (Math.abs(remaining) > SHARE_EPSILON) {
                row.advice = Math.abs(row.ledger) <= SHARE_EPSILON && row.twsAvgCost
                    ? '账本无该持仓；可人工采信 TWS 当前均价为基线。'
                    : '股份差额只是当前状态；请导入 CSV 或手工录入真实成交。';
            }
        });

        const all = sortPositionRows(rows.concat(optionRows));
        return {
            symbol,
            accounts,
            rows: all,
            mismatches: all.filter((row) => row.status !== 'match' && row.status !== 'explained'),
            balanced: all.every(
                (row) => row.status === 'match' || row.status === 'explained'),
            identityConflicts: optionRows.filter(
                (row) => row.status === 'identity_conflict'),
        };
    }

    /**
     * Build a current-date baseline from a complete authoritative TWS-only
     * position. This deliberately handles only a whole missing position:
     * applying TWS's blended average cost to one missing slice of a partly
     * recorded position would invent that slice's historical premium.
     *
     * The caller still performs the explicit confirmed write. Returning
     * null keeps missing/invalid TWS cost evidence on the manual-review path.
     */
    function buildTwsAdoptionEvent(row, options) {
        const item = row || {};
        const opts = options || {};
        const tradeDate = _isoDate(opts.today);
        const snapshotTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/
            .test(String(opts.snapshotTimestamp || ''))
            ? String(opts.snapshotTimestamp) : '';
        const avgCost = _finiteOrNull(item.twsAvgCost);
        if (!tradeDate || avgCost === null || avgCost <= 0
            || Math.abs(_number(item.ledger)) > SHARE_EPSILON
            || Math.abs(_number(item.tws)) <= SHARE_EPSILON
            || item.adoptionBlocked) {
            return null;
        }

        let event = null;
        if (item.kind === 'option' && item.status === 'tws_only'
            && !item.identityConflict) {
            event = {
                kind: 'option_trade',
                tradeDate,
                account: String(item.account || ''),
                right: item.right,
                strike: item.strike,
                expiry: item.expiry,
                contracts: _number(item.tws),
                sharesPerContract: item.sharesPerContract,
                conId: item.conId,
                localSymbol: item.localSymbol,
                optionSecType: item.optionSecType || 'OPT',
                price: avgCost,
                fees: 0,
                source: 'reconcile',
                tag: 'tws_snapshot',
                note: 'Adopted from an authoritative TWS position snapshot at '
                    + 'TWS average cost. TWS supplies no original trade date, so '
                    + 'this is a current-date opening baseline.',
            };
        } else if (item.kind === 'shares' && item.status === 'quantity_mismatch') {
            event = {
                kind: 'opening_balance',
                tradeDate,
                account: String(item.account || ''),
                shares: _number(item.tws),
                price: avgCost,
                fees: 0,
                source: 'reconcile',
                tag: 'tws_snapshot',
                note: 'Adopted from an authoritative TWS position snapshot at '
                    + 'TWS average cost. TWS supplies no original trade date, so '
                    + 'this is a current-date opening baseline.',
            };
        }
        if (!event) return null;
        if (snapshotTimestamp) {
            // A date alone cannot distinguish a same-day trade before the
            // snapshot from one made afterwards. Preserve local broker-time
            // ordering evidence in the immutable audit note.
            event.brokerTimestamp = snapshotTimestamp;
            event.note += ` Snapshot timestamp ${snapshotTimestamp}.`;
        }
        event.cashAmount = deriveCashAmount(event);
        return event;
    }

    /**
     * Convert reviewed TWS execution rows into the same event shape as a CSV
     * import. Broker execId is the immutable de-duplication identity. Missing
     * commissions are blocking rather than silently booking a permanently
     * understated cost row that a later retry cannot update.
     */
    function buildExecutionImport(executions, options) {
        const opts = options || {};
        const wantedAccount = _upper(opts.account);
        const wantedSymbol = _upper(opts.symbol);
        _refuseFutures(opts.secType);
        const defaultMultiplier = Math.abs(_number(opts.defaultSharesPerContract)) || 100;
        const knownRefs = new Set((opts.existingExternalRefs || []).map((item) => {
            if (typeof item === 'string') return `${wantedAccount}\u0000${item}`;
            return `${_upper((item || {}).account)}\u0000${String((item || {}).externalRef || '')}`;
        }));
        const batchRefLines = new Map();
        // Seed the walk with the ledger's current option positions. This lets
        // a real BOT against an existing short (or SLD against an existing
        // long) retain its broker cash while being identified as a Close.
        // A fill that crosses through zero remains a generic execution: one
        // event cannot truthfully be labelled wholly close or wholly open.
        const optionPositions = new Map();
        (Array.isArray(opts.existingOpen) ? opts.existingOpen : []).forEach((item) => {
            const key = contractKey(item);
            optionPositions.set(key, _round(
                _number(optionPositions.get(key)) + _number(item.contracts), 6));
        });
        const result = {
            format: 'tws_api',
            account: wantedAccount,
            events: [],
            problems: [],
            openings: { drafts: [], shareDrafts: [], openingShares: 0 },
            unmappedColumns: [],
            summary: {
                total: Array.isArray(executions) ? executions.length : 0,
                drafted: 0,
                problems: 0,
                skipped: 0,
                byKind: {},
            },
        };

        (Array.isArray(executions) ? executions : []).forEach((raw, index) => {
            const row = raw || {};
            const lineNumber = index + 1;
            const execId = String(row.execId || '').trim();
            const account = _upper(row.account);
            const symbol = _upper(row.symbol);
            const secType = _upper(row.secType);
            const timestamp = String(row.brokerTimestamp || '').trim();
            const side = _upper(row.side);
            const quantity = _finiteOrNull(row.quantity);
            const price = _finiteOrNull(row.price);
            const multiplier = Math.abs(_number(row.multiplier)) || defaultMultiplier;
            const externalRef = execId ? `ibkr-exec-${execId}` : '';
            const rawLabel = `${account || '?'} ${symbol || '?'} ${secType || '?'} `
                + `${side || '?'} ${quantity === null ? '?' : quantity}`;

            function problem(reason) {
                result.problems.push({ lineNumber, reason, raw: rawLabel });
            }

            if (!execId || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(timestamp)) {
                problem('TWS execution is missing execId or an exact broker timestamp');
                return;
            }
            if ((wantedAccount && account !== wantedAccount)
                || (wantedSymbol && symbol !== wantedSymbol)) {
                result.summary.skipped += 1;
                return;
            }
            // FUT and FOP fills belong to the standalone FOP ledger.
            if (secType !== 'STK' && secType !== 'OPT') {
                result.summary.skipped += 1;
                return;
            }
            const externalRefKey = `${account}\u0000${externalRef}`;
            if (knownRefs.has(externalRefKey)) {
                result.summary.skipped += 1;
                return;
            }
            if (batchRefLines.has(externalRefKey)) {
                problem(`同一批 TWS 成交中 execId ${execId} 重复；`
                    + `首次出现在第 ${batchRefLines.get(externalRefKey)} 行`);
                return;
            }
            batchRefLines.set(externalRefKey, lineNumber);
            if (row.commissionAvailable !== true
                || _finiteOrNull(row.commission) === null) {
                problem(`成交 ${execId} 的佣金回报尚未到齐；请稍后重新拉取，避免永久少记费用`);
                return;
            }
            if (quantity === null || quantity <= 0 || price === null || price < 0
                || (side !== 'BOT' && side !== 'BUY'
                    && side !== 'SLD' && side !== 'SELL')) {
                problem(`成交 ${execId} 的方向、数量或价格无效`);
                return;
            }
            // The ledger is single-currency. A contract quoted in another
            // currency, or a fee charged in one, is a foreign amount: adding
            // it to this book's cash as if it were local misstates the cost
            // by the whole exchange rate.
            const bookCurrency = _upper(opts.currency);
            const contractCurrency = _upper(row.currency);
            const feeCurrency = _upper(row.commissionCurrency);
            if (bookCurrency && contractCurrency && contractCurrency !== bookCurrency) {
                problem(`成交 ${execId} 的合约币种 ${contractCurrency} 与账本币种 ${bookCurrency} 不同`);
                return;
            }
            if (bookCurrency && feeCurrency && feeCurrency !== bookCurrency) {
                problem(`成交 ${execId} 的手续费币种 ${feeCurrency} 与账本币种 ${bookCurrency} 不同；`
                    + '外币手续费不能直接计入本币现金');
                return;
            }

            const signedQuantity = (side === 'BOT' || side === 'BUY')
                ? quantity : -quantity;
            const commission = _finiteOrNull(row.commission);
            const fees = commission === null ? 0 : Math.max(commission, 0);
            const base = {
                tradeDate: timestamp.slice(0, 10),
                brokerTimestamp: timestamp,
                account,
                price: Math.abs(price),
                fees,
                source: 'execution_report',
                tag: 'ibkr_exec',
                externalRef,
                lineNumber,
                // The order id lets a later statement Order row be matched
                // to exactly the fills of that order, not to a guess about
                // which fills sat next to each other in time.
                note: `Imported from TWS API execution ${execId}`
                    + (row.permId !== null && row.permId !== undefined && row.permId !== ''
                        ? `; permId ${row.permId}` : '')
                    + (row.orderRef ? `; orderRef ${row.orderRef}` : ''),
            };
            let event;
            if (secType === 'STK') {
                event = Object.assign(base, {
                    kind: 'share_trade',
                    shares: signedQuantity,
                });
            } else {
                const expiry = _dateDigits(row.expiry).slice(0, 8);
                const right = _upper(row.right).slice(0, 1);
                const strike = _finiteOrNull(row.strike);
                if (!expiry || (right !== 'P' && right !== 'C')
                    || strike === null || !multiplier) {
                    problem(`成交 ${execId} 缺少期权到期日、方向、行权价或乘数`);
                    return;
                }
                event = Object.assign(base, {
                    kind: 'option_trade',
                    right,
                    strike,
                    expiry,
                    contracts: signedQuantity,
                    sharesPerContract: multiplier,
                    conId: row.conId === undefined ? null : row.conId,
                    localSymbol: row.localSymbol || '',
                    optionSecType: secType,
                });
                const key = contractKey(event);
                const before = _number(optionPositions.get(key));
                const closesWithoutCrossing = Math.abs(before) > EPSILON
                    && Math.sign(before) !== Math.sign(signedQuantity)
                    && Math.abs(signedQuantity) <= Math.abs(before) + EPSILON;
                if (closesWithoutCrossing) event.tag = 'ibkr_close';
                optionPositions.set(key, _round(before + signedQuantity, 6));
            }
            event.cashAmount = deriveCashAmount(event);
            result.events.push(event);
            result.summary.byKind[event.kind] = (result.summary.byKind[event.kind] || 0) + 1;
            if (commission !== null && commission < 0) {
                const rebate = {
                    kind: 'fee',
                    tradeDate: timestamp.slice(0, 10),
                    brokerTimestamp: timestamp,
                    account,
                    cashAmount: Math.abs(commission),
                    fees: 0,
                    source: 'execution_report',
                    tag: 'ibkr_rebate',
                    externalRef: `${externalRef}-rebate`,
                    lineNumber,
                    note: `Exchange commission rebate from TWS API execution ${execId}`,
                };
                result.events.push(rebate);
                result.summary.byKind.fee = (result.summary.byKind.fee || 0) + 1;
            }
        });
        result.summary.drafted = result.events.length;
        result.summary.problems = result.problems.length;
        return result;
    }

    /**
     * Match reviewed TWS Close events to one position-reconciliation row.
     * The match is deliberately exact on account, structural contract,
     * optional conId and signed quantity. A partial or oversized set remains
     * unconfirmed instead of guessing which execution changed the position.
     */
    function matchReconciliationClose(row, events) {
        const item = row || {};
        const expected = _finiteOrNull(item.difference);
        const reducible = item.kind === 'option' && expected !== null
            && Math.abs(expected) > SHARE_EPSILON
            && Math.abs(_number(item.tws)) < Math.abs(_number(item.ledger))
            && (Math.abs(_number(item.tws)) <= SHARE_EPSILON
                || Math.sign(_number(item.tws)) === Math.sign(_number(item.ledger)))
            && Math.sign(expected) === -Math.sign(_number(item.ledger));
        if (!reducible || item.identityConflict) {
            return { eligible: false, complete: false, expectedContracts: 0,
                matchedContracts: 0, events: [] };
        }
        const wantedKey = contractKey(item);
        const wantedConId = item.conId === null || item.conId === undefined
            || item.conId === '' ? '' : String(item.conId);
        const matched = (Array.isArray(events) ? events : []).filter((event) => {
            if (!event || event.kind !== 'option_trade'
                || event.source !== 'execution_report' || event.tag !== 'ibkr_close'
                || contractKey(event) !== wantedKey
                || Math.sign(_number(event.contracts)) !== Math.sign(expected)) {
                return false;
            }
            const eventConId = event.conId === null || event.conId === undefined
                || event.conId === '' ? '' : String(event.conId);
            return !wantedConId || !eventConId || wantedConId === eventConId;
        });
        const total = _round(matched.reduce(
            (sum, event) => sum + _number(event.contracts), 0), 6);
        return {
            eligible: true,
            complete: Math.abs(total - expected) <= SHARE_EPSILON,
            expectedContracts: expected,
            matchedContracts: total,
            events: matched,
        };
    }

    /**
     * Match reviewed TWS executions to the complete signed quantity gap for
     * one option contract. This is broader than matchReconciliationClose:
     * a missing opening/increase is just as much a real ledger event as a
     * missing close. Every same-contract execution in the returned window is
     * included and its net movement must equal TWS - ledger exactly; offsetting
     * opens/closes are therefore never cherry-picked to manufacture a match.
     */
    function matchReconciliationExecution(row, events) {
        const item = row || {};
        const expected = _finiteOrNull(item.difference);
        const eligible = item.kind === 'option' && expected !== null
            && Math.abs(expected) > SHARE_EPSILON && !item.identityConflict;
        if (!eligible) {
            return { eligible: false, complete: false, expectedContracts: 0,
                matchedContracts: 0, events: [], movement: '' };
        }
        const wantedKey = contractKey(item);
        const wantedConId = item.conId === null || item.conId === undefined
            || item.conId === '' ? '' : String(item.conId);
        const matched = (Array.isArray(events) ? events : []).filter((event) => {
            if (!event || event.kind !== 'option_trade'
                || event.source !== 'execution_report'
                || (event.tag !== 'ibkr_exec' && event.tag !== 'ibkr_close')
                || contractKey(event) !== wantedKey) {
                return false;
            }
            const eventConId = event.conId === null || event.conId === undefined
                || event.conId === '' ? '' : String(event.conId);
            return !wantedConId || !eventConId || wantedConId === eventConId;
        });
        const total = _round(matched.reduce(
            (sum, event) => sum + _number(event.contracts), 0), 6);
        const ledger = _number(item.ledger);
        const tws = _number(item.tws);
        const closesWithoutReversal = Math.abs(ledger) > SHARE_EPSILON
            && Math.abs(tws) < Math.abs(ledger)
            && (Math.abs(tws) <= SHARE_EPSILON
                || Math.sign(tws) === Math.sign(ledger));
        return {
            eligible: true,
            complete: matched.length > 0
                && Math.abs(total - expected) <= SHARE_EPSILON,
            expectedContracts: expected,
            matchedContracts: total,
            events: matched,
            movement: closesWithoutReversal ? 'close' : 'position_change',
        };
    }

    /**
     * Last-resort draft for a position gap using TWS's blended AvgCost.
     * This never writes and deliberately uses only the unexplained delta.
     * AvgCost describes the whole live position, not that missing slice, so
     * the audit note makes the approximation impossible to overlook.
     */
    function buildTwsAvgCostGapDraft(row, options) {
        const item = row || {};
        const opts = options || {};
        const tradeDate = _isoDate(opts.today);
        const avgCost = _finiteOrNull(item.twsAvgCost);
        const difference = _finiteOrNull(item.difference);
        if (!tradeDate || avgCost === null || avgCost <= 0
            || difference === null || Math.abs(difference) <= SHARE_EPSILON
            || item.identityConflict) return null;
        const base = {
            tradeDate,
            account: String(item.account || ''),
            price: avgCost,
            fees: 0,
            note: 'Fallback draft from current TWS AvgCost. AvgCost is blended across '
                + 'the whole live position and may mix opens/closes; verify against '
                + 'executions or an Activity Statement before writing.',
        };
        let event = null;
        if (item.kind === 'shares') {
            event = Object.assign(base, {
                kind: 'share_trade', shares: difference,
            });
        } else if (item.kind === 'option') {
            event = Object.assign(base, {
                kind: 'option_trade',
                right: item.right,
                strike: item.strike,
                expiry: item.expiry,
                contracts: difference,
                sharesPerContract: item.sharesPerContract,
                conId: item.conId,
                localSymbol: item.localSymbol,
                optionSecType: item.optionSecType || 'OPT',
            });
        }
        if (!event) return null;
        event.cashAmount = deriveCashAmount(event);
        return event;
    }

    function _describeOption(symbol, descriptor) {
        const strike = _finiteOrNull(descriptor.strike);
        return `${symbol} ${descriptor.expiry || ''} ${descriptor.right || ''}`
            + `${strike === null ? '' : strike}`;
    }

    function _isoDate(value) {
        const digits = _dateDigits(value);
        if (digits.length >= 8) {
            return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
        }
        return String(value || '');
    }

    /**
     * Closes in a batch that nothing backs, with the size of each gap.
     *
     * Importing a broker statement that starts mid-life is the normal case,
     * not an error: contracts opened before the statement period close
     * inside it, so the batch closes positions it never opened. The store
     * refuses such a batch outright (and it should - a stranded close makes
     * the cost silently wrong), so the preview has to find them first and
     * say exactly which contracts are missing their opening.
     *
     * `existingOpen` seeds the walk with what the ledger already holds, so
     * a second statement layered onto real history reports nothing.
     *
     * Rows are read the way computeLedger reads them: an option_split row
     * empties one series (a close that must be backed) and fills its
     * adjusted series, and identities are resolved per split epoch. A
     * close of the adjusted series is backed by the conversion, not by
     * rows at its own strike.
     */
    function findUnbackedCloses(events, options) {
        const opts = options || {};
        const existing = Array.isArray(opts.existingOpen) ? opts.existingOpen : [];
        // A voided row moves nothing and lends no identity.
        const ordered = _sortEvents((Array.isArray(events) ? events : []).filter(
            (event) => event && typeof event === 'object' && !event.voidedAtUtc));
        const epochs = splitEpochs(ordered);
        const movements = [];
        ordered.forEach((event) => {
            if (event.kind === 'option_split') movements.push(...optionMovements(event));
            else if (OPTION_KINDS.indexOf(event.kind) >= 0) movements.push(event);
        });
        const identityResolution = _buildIdentityResolution(
            existing.concat(movements), (item) => {
                if (item && item.side && item.event) {
                    const before = epochs.get(item.event) || 0;
                    return item.side === 'split_in' ? before + 1 : before;
                }
                return epochs.has(item) ? epochs.get(item) : _number(item && item.splitEpoch);
            }).byItem;
        const seeds = new Map();
        existing.forEach((item) => {
            const resolved = identityResolution.get(item);
            const key = resolved ? resolved.key : (item.key || contractKey(item));
            seeds.set(key, _round(_number(seeds.get(key)) + _number(item.contracts), 6));
        });

        const states = new Map();
        const gaps = new Map();
        movements.forEach((event) => {
            const resolved = identityResolution.get(event);
            const key = resolved ? resolved.key : contractKey(event);
            if (!states.has(key)) {
                states.set(key, { position: _number(seeds.get(key)) });
            }
            const state = states.get(key);
            const contracts = _number(event.contracts);

            if (event.side === 'split_out' || _isClosingOptionEvent(event)) {
                let deficit = 0;
                if (contracts > 0 && state.position > -contracts + EPSILON) {
                    deficit = contracts + state.position;
                    // Pretend the missing position was there so one gap is
                    // reported once instead of cascading into every later row.
                    state.position -= deficit;
                } else if (contracts < 0 && state.position < -contracts - EPSILON) {
                    deficit = -contracts - state.position;
                    state.position += deficit;
                }
                if (deficit > EPSILON) {
                    const existing = gaps.get(key);
                    if (existing) {
                        existing.missingContracts = _round(
                            existing.missingContracts
                            + (contracts > 0 ? -deficit : deficit), 6);
                    } else {
                        gaps.set(key, {
                            key,
                            account: String(event.account || ''),
                            right: event.right || '',
                            strike: _finiteOrNull(event.strike),
                            expiry: event.expiry || '',
                            conId: event.conId === undefined ? null : event.conId,
                            localSymbol: event.localSymbol || '',
                            sharesPerContract: _number(event.sharesPerContract)
                                || _number(opts.defaultSharesPerContract) || 100,
                            multiplierInKey: true,
                            // Signed the way the missing OPENING trade would be:
                            // a close that needed a short implies a short open.
                            missingContracts: _round(
                                contracts > 0 ? -deficit : deficit, 6),
                            firstDate: String(event.tradeDate || ''),
                        });
                    }
                }
            }
            state.position = _round(state.position + contracts, 6);
        });
        return Array.from(gaps.values()).sort(
            (left, right) => (left.key < right.key ? -1 : 1));
    }

    /**
     * Opening stubs that make an unbacked batch importable.
     *
     * The premium is genuinely unknown - it is not in this file - so the
     * stub carries zero and is tagged, never quietly invented. The position
     * arithmetic becomes correct and the cost stays visibly incomplete
     * until the earlier statement is imported or the premium is filled in.
     */
    function buildPriorOpenDrafts(gaps, options) {
        const opts = options || {};
        const tradeDate = String(opts.tradeDate || '');
        return (gaps || []).map((gap) => ({
            kind: 'option_trade',
            tradeDate,
            account: gap.account,
            right: gap.right,
            strike: gap.strike,
            expiry: gap.expiry,
            contracts: gap.missingContracts,
            sharesPerContract: gap.sharesPerContract,
            conId: gap.conId,
            localSymbol: gap.localSymbol,
            price: 0,
            fees: 0,
            cashAmount: 0,
            source: 'csv_import',
            tag: 'prior_open',
            note: 'Opened before this statement period; premium unknown, '
                + 'fill it in or import the earlier statement.',
        }));
    }

    /**
     * Premium that stopped being at risk inside a trailing window.
     *
     * Dated by REALIZATION, not by trade: a credit taken in on a contract
     * that is still open is money received but still exposed, and counting
     * it as income overstates every rate computed from it. A contract opened
     * in one window and closed in another therefore lands wholly in the
     * window that closed it, together with whatever it cost to close.
     */
    function realizedPremiumWindow(ledger, options) {
        const opts = options || {};
        const since = String(opts.since || '');
        const until = String(opts.until || '');
        const entries = (ledger && Array.isArray(ledger.realizations))
            ? ledger.realizations : [];
        let total = 0;
        entries.forEach((entry) => {
            const date = String(entry.tradeDate || '');
            if (since && date < since) return;
            if (until && date > until) return;
            // Premium-income windows are seller-strategy metrics. Long-option
            // protection/convexity cash remains in the economic ledger but is
            // intentionally excluded here.
            total += _number(entry.shortAmount);
        });
        return _round(total, 6);
    }

    globalScope.OptionComboCostBasisCore = {
        ALLOWED_CLIENT_ACTIONS,
        FUTURES_FROZEN_WRITE_ACTIONS,
        FUTURES_FROZEN_MESSAGE,
        frozenFuturesWriteReason,
        EVENT_KINDS,
        GROUP_ONLY_EVENT_KINDS,
        OPTION_KINDS,
        CLOSING_KINDS,
        BASIS_MODES,
        contractKey,
        compareEventOrder,
        splitPhase,
        splitEpochs,
        isStandardSplitRatio,
        strikeToCents,
        splitStrikeCents,
        splitStrike,
        optionRoot,
        optionMovements,
        planSplitGroup,
        deriveCashAmount,
        deliveredShares,
        computeLedger,
        openShortPremiumByExpiry,
        summarizeCost,
        computeOptionSettlementScenario,
        buildReconciliation,
        sortPositionRows,
        buildTwsAdoptionEvent,
        buildExecutionImport,
        matchReconciliationClose,
        matchReconciliationExecution,
        buildTwsAvgCostGapDraft,
        findUnbackedCloses,
        buildPriorOpenDrafts,
        realizedPremiumWindow,
    };
})(typeof window !== 'undefined' ? window : globalThis);
