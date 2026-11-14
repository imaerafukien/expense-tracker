/**
 * @purpose Renders the hierarchical `<option>` list (parent group headers + indented leaf children +
 *          standalone accounts) used by every account picker in the Debt Tracker modals.
 *          Replaces four copy-pasted IIFE blocks with one deep, DOM-identical component.
 *
 * @primitive Account (Domain: EXP)
 *
 * @invariant Parent group headers are rendered as disabled options so only leaf accounts are selectable.
 */

import React from 'react';
import type { Account } from '../../firebase/accounts';
import { buildAccountHierarchy } from '../../utils/accountHierarchy';

/**
 * @purpose Emits `<option>` elements for all accounts grouped by parent hierarchy; place inside a `<select>`
 *          after any caller-specific sentinel option (e.g. "unlinked").
 */
export default function AccountHierarchyOptions({ accounts }: { accounts: Account[] }) {
    const hierarchy = buildAccountHierarchy(accounts);
    return (
        <React.Fragment>
            {hierarchy.parentGroups.map(group => (
                <React.Fragment key={group.account.id}>
                    <option disabled value="">
                        ── {group.account.name} ──
                    </option>
                    {group.children.map(child => (
                        <option key={child.id} value={child.id}>
                            &nbsp;&nbsp;&nbsp;&nbsp;{child.name} ({child.type})
                        </option>
                    ))}
                </React.Fragment>
            ))}
            {hierarchy.standaloneAccounts.map(acc => (
                <option key={acc.id} value={acc.id}>
                    {acc.name} ({acc.type})
                </option>
            ))}
        </React.Fragment>
    );
}
