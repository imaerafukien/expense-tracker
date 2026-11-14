/**
 * @purpose Financial account row renderer for settings view supporting inline editing, balance adjustments, and parent assignment.
 */

import React from 'react';
import { CornerDownRight, Edit2, Trash2, Check, X, Star } from 'lucide-react';
import type { Account } from '../../firebase/accounts';
import { Combobox, type ComboboxOption } from '../Combobox';
import { formatCurrency } from '../../utils/formatters';

/**
 * @purpose Component properties for AccountRowItem configuring row data, editing state, and mutating handlers.
 */
export interface AccountRowItemProps {
    account: Account;
    isChild?: boolean;
    section: 'asset' | 'liability';
    isEditing: boolean;
    editName: string;
    editParentId: string;
    editBalance: string;
    editCreditLimit: string;
    editError: string | null;
    parentOptions: ComboboxOption[];
    onStartEdit: (account: Account) => void;
    onCancelEdit: () => void;
    onSaveEdit: (accountId: string) => void;
    onDelete: (accountId: string) => void;
    onSetDefault?: (accountId: string) => void;
    onNameChange: (val: string) => void;
    onParentChange: (val: string) => void;
    onBalanceChange: (val: string) => void;
    onCreditLimitChange: (val: string) => void;
}

/**
 * @purpose Render individual account row in settings list with read and inline-edit modes.
 * @primitive AccountRowItem React component.
 */
export const AccountRowItem: React.FC<AccountRowItemProps> = ({
    account,
    isChild = false,
    section,
    isEditing,
    editName,
    editParentId,
    editBalance,
    editCreditLimit,
    editError,
    parentOptions,
    onStartEdit,
    onCancelEdit,
    onSaveEdit,
    onDelete,
    onSetDefault,
    onNameChange,
    onParentChange,
    onBalanceChange,
    onCreditLimitChange
}) => {
    const isCredit = section === 'liability' || account.type === 'credit';

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            if (account.id) onSaveEdit(account.id);
        } else if (e.key === 'Escape') {
            onCancelEdit();
        }
    };

    return (
        <div className={`settings-account-row ${isChild ? 'is-child' : ''}`}>
            {isChild && (
                <div className="row-corner-icon">
                    <CornerDownRight size={13} />
                </div>
            )}

            {isEditing ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem', width: '100%' }}>
                    {editError && (
                        <div className="settings-inline-error" role="alert">
                            {editError}
                        </div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                        <input
                            type="text"
                            value={editName}
                            onChange={(e) => onNameChange(e.target.value)}
                            autoFocus
                            onKeyDown={handleKeyDown}
                            style={{ flex: '2 1 140px', padding: '0.2rem 0.4rem', fontSize: '0.8rem' }}
                        />
                        <button
                            type="button"
                            onClick={() => account.id && onSaveEdit(account.id)}
                            className="settings-icon-btn success"
                            title="Save"
                        >
                            <Check size={16} />
                        </button>
                        <button
                            type="button"
                            onClick={onCancelEdit}
                            className="settings-icon-btn"
                            title="Cancel"
                        >
                            <X size={16} />
                        </button>
                    </div>

                    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                        <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flex: '1 1 180px', minWidth: 0 }}>
                            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Group:</span>
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <Combobox
                                    value={editParentId}
                                    onChange={(val) => onParentChange(val)}
                                    options={parentOptions}
                                    placeholder="None (Make Standalone)"
                                    hasCreateAction={false}
                                />
                            </div>
                        </div>

                        <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flex: '1 1 130px' }}>
                            <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                                {isCredit ? 'Debt (₱):' : 'Balance (₱):'}
                            </span>
                            <input
                                type="number"
                                step="0.01"
                                placeholder={isCredit ? "Debt (₱)" : "Balance (₱)"}
                                value={editBalance}
                                onChange={(e) => onBalanceChange(e.target.value)}
                                onKeyDown={handleKeyDown}
                                style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.8rem', minWidth: '60px' }}
                            />
                        </div>

                        {isCredit && (
                            <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flex: '1 1 130px' }}>
                                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>Limit (₱):</span>
                                <input
                                    type="number"
                                    step="1000"
                                    placeholder="Credit Limit (₱)"
                                    value={editCreditLimit}
                                    onChange={(e) => onCreditLimitChange(e.target.value)}
                                    onKeyDown={handleKeyDown}
                                    style={{ flex: 1, padding: '0.2rem 0.4rem', fontSize: '0.8rem', minWidth: '60px' }}
                                />
                            </div>
                        )}
                    </div>
                </div>
            ) : (
                <>
                    <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.45rem', flexWrap: 'wrap' }}>
                            <span style={{ fontWeight: 500 }}>{account.name}</span>
                            {account.isDefault && (
                                <span
                                    style={{
                                        fontSize: '0.65rem',
                                        fontWeight: 700,
                                        padding: '1px 6px',
                                        borderRadius: '999px',
                                        background: 'rgba(245, 158, 11, 0.16)',
                                        border: '1px solid rgba(245, 158, 11, 0.45)',
                                        color: '#fbbf24',
                                        letterSpacing: '0.04em'
                                    }}
                                >
                                    DEFAULT
                                </span>
                            )}
                        </div>
                        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                            {account.type.toUpperCase()} • {formatCurrency(account.balance || 0)}
                            {isCredit && account.creditLimit ? ` • Limit: ${formatCurrency(account.creditLimit)}` : ''}
                        </div>
                    </div>
                    <div style={{ display: 'flex', gap: '0.2rem', alignItems: 'center' }}>
                        {onSetDefault && account.id && (
                            <button
                                type="button"
                                onClick={() => account.id && onSetDefault(account.id)}
                                className="settings-icon-btn"
                                title={account.isDefault ? 'Unset default payment account' : 'Set as default payment account'}
                                aria-label={account.isDefault ? `Unset ${account.name} as default payment account` : `Set ${account.name} as default payment account`}
                                style={{ color: account.isDefault ? '#fbbf24' : undefined }}
                            >
                                <Star size={13} fill={account.isDefault ? '#fbbf24' : 'none'} />
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => onStartEdit(account)}
                            className="settings-icon-btn"
                            title="Edit"
                        >
                            <Edit2 size={13} />
                        </button>
                        <button
                            type="button"
                            onClick={() => account.id && onDelete(account.id)}
                            className="settings-icon-btn danger"
                            title="Delete"
                        >
                            <Trash2 size={13} />
                        </button>
                    </div>
                </>
            )}
        </div>
    );
};
