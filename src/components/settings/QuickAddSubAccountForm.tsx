/**
 * @purpose Inline sub-account creation form row nested directly beneath a parent account in settings.
 */

import React from 'react';
import { CornerDownRight, Check, X } from 'lucide-react';
import type { Account } from '../../firebase/accounts';

/**
 * @purpose Component properties for QuickAddSubAccountForm configuring parent account, field states, and submit callbacks.
 */
export interface QuickAddSubAccountFormProps {
    parentAccount: Account;
    section: 'asset' | 'liability';
    name: string;
    balance: string;
    creditLimit: string;
    error: string | null;
    onNameChange: (val: string) => void;
    onBalanceChange: (val: string) => void;
    onCreditLimitChange: (val: string) => void;
    onSave: (parentAccount: Account, section: 'asset' | 'liability') => void;
    onCancel: () => void;
}

/**
 * @purpose Render compact indented sub-account creation form with keyboard shortcut handling (Enter/Escape).
 * @primitive QuickAddSubAccountForm React component.
 */
export const QuickAddSubAccountForm: React.FC<QuickAddSubAccountFormProps> = ({
    parentAccount,
    section,
    name,
    balance,
    creditLimit,
    error,
    onNameChange,
    onBalanceChange,
    onCreditLimitChange,
    onSave,
    onCancel
}) => {
    const isCredit = section === 'liability';

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            onSave(parentAccount, section);
        } else if (e.key === 'Escape') {
            onCancel();
        }
    };

    return (
        <div className="settings-quick-add-box">
            <div className="settings-quick-add-corner">
                <CornerDownRight size={13} />
            </div>
            {error && (
                <div className="settings-inline-error" role="alert">
                    {error}
                </div>
            )}
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                <input
                    type="text"
                    placeholder={isCredit ? "Card name (e.g. Platinum Rewards)..." : "Sub-account name..."}
                    value={name}
                    onChange={(e) => onNameChange(e.target.value)}
                    autoFocus
                    onKeyDown={handleKeyDown}
                    style={{ flex: '2 1 140px', padding: '0.2rem 0.4rem', fontSize: '0.8rem' }}
                />
                <input
                    type="number"
                    step="0.01"
                    placeholder={isCredit ? "Debt (₱)" : "Balance (₱)"}
                    value={balance}
                    onChange={(e) => onBalanceChange(e.target.value)}
                    onKeyDown={handleKeyDown}
                    style={{ flex: isCredit ? '1 1 70px' : '1 1 80px', padding: '0.2rem 0.4rem', fontSize: '0.8rem' }}
                />
                {isCredit && (
                    <input
                        type="number"
                        step="1000"
                        placeholder="Limit (₱)"
                        value={creditLimit}
                        onChange={(e) => onCreditLimitChange(e.target.value)}
                        onKeyDown={handleKeyDown}
                        style={{ flex: '1 1 70px', padding: '0.2rem 0.4rem', fontSize: '0.8rem' }}
                    />
                )}
                <div style={{ display: 'flex', gap: '0.2rem', alignItems: 'center' }}>
                    <button
                        type="button"
                        onClick={() => onSave(parentAccount, section)}
                        className="settings-icon-btn success"
                        title={isCredit ? "Save Card" : "Save Sub-Account"}
                    >
                        <Check size={16} />
                    </button>
                    <button
                        type="button"
                        onClick={onCancel}
                        className="settings-icon-btn"
                        title="Cancel"
                    >
                        <X size={16} />
                    </button>
                </div>
            </div>
        </div>
    );
};
