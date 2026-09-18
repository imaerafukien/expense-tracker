import React, { useState, useEffect, useMemo } from 'react';
import { useAuth } from '../context/AuthContext';
import {
    getAccounts,
    getCategories,
    addTransaction,
    updateTransaction,
    getContacts,
    addDebtRecord,
    type Account,
    type Category,
    type Contact
} from '../firebase/db';
import { storage } from '../firebase/config';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { api } from '../services/api';
import { formatCurrency } from '../utils/formatters';
import { X, UploadCloud, Sparkles, CheckSquare, Square, ShoppingBag, ArrowRight, AlertCircle, Info, Users } from 'lucide-react';
import './ReceiptScannerModal.css';

export interface ReceiptItem {
    id: string;
    name: string;
    quantity: number;
    unitPrice: number;
    totalPrice: number;
    suggestedCategory: string;
    selected: boolean;
}

export interface ReceiptBreakdown {
    merchant: string;
    date: string;
    currency: string;
    subtotal: number;
    tax: number;
    serviceCharge: number;
    discount: number;
    total: number;
    items: ReceiptItem[];
    confidenceScore: number;
    isTaxInclusive?: boolean;
}

interface ReceiptScannerModalProps {
    isOpen: boolean;
    onClose: () => void;
    onTransactionAdded: () => void;
}

export default function ReceiptScannerModal({ isOpen, onClose, onTransactionAdded }: ReceiptScannerModalProps) {
    const { user } = useAuth();

    // Data state
    const [accounts, setAccounts] = useState<Account[]>([]);
    const [categories, setCategories] = useState<Category[]>([]);
    const [contacts, setContacts] = useState<Contact[]>([]);
    const [selectedAccountId, setSelectedAccountId] = useState<string>('');
    const [selectedCategoryName, setSelectedCategoryName] = useState<string>('Food & Dining');

    // Upload & Analysis state
    const [selectedFile, setSelectedFile] = useState<File | null>(null);
    const [previewUrl, setPreviewUrl] = useState<string | null>(null);
    const [isAnalyzing, setIsAnalyzing] = useState<boolean>(false);
    const [isSaving, setIsSaving] = useState<boolean>(false);
    const [breakdown, setBreakdown] = useState<ReceiptBreakdown | null>(null);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    // Form editing state
    const [merchant, setMerchant] = useState<string>('');
    const [date, setDate] = useState<string>('');
    const [itemSelection, setItemSelection] = useState<Record<string, boolean>>({});
    const [itemAssignments, setItemAssignments] = useState<Record<string, string>>({});

    useEffect(() => {
        if (!user) return;
        const load = async () => {
            const [accs, cats, cnts] = await Promise.all([
                getAccounts(user.uid),
                getCategories(user.uid),
                getContacts(user.uid)
            ]);
            setAccounts(accs);
            setCategories(cats);
            setContacts(cnts);
            if (accs.length > 0) {
                // Default to wallet or first account
                const defaultAcc = accs.find(a => a.type === 'wallet') || accs[0];
                setSelectedAccountId(defaultAcc.id || '');
            }
        };
        load();
    }, [user]);

    const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        setSelectedFile(file);
        setErrorMessage(null);
        setBreakdown(null);
        const reader = new FileReader();
        reader.onload = async (event) => {
            const base64Data = (event.target?.result as string) || '';
            setPreviewUrl(base64Data);
            await analyzeReceipt(base64Data, file.type);
        };
        reader.readAsDataURL(file);
    };

    const analyzeReceipt = async (base64String: string, mimeType: string) => {
        setIsAnalyzing(true);
        setErrorMessage(null);
        try {
            // Strip data URL prefix if present
            const cleanBase64 = base64String.includes('base64,')
                ? base64String.split('base64,')[1]
                : base64String;

            const categoryNames = categories.map(c => c.name);

            // Call centralized MCP backend API with Bearer token
            const resJson = await api.parseReceipt({
                imageBase64: cleanBase64,
                mimeType,
                userCategories: categoryNames
            }, user);

            const data: ReceiptBreakdown = resJson.breakdown;

            if (!data || !data.items || data.items.length === 0) {
                throw new Error('No items could be extracted from this receipt. Please ensure the image is clear and well-lit.');
            }

            setBreakdown(data);
            setMerchant(data.merchant || '');
            setDate(data.date || new Date().toISOString().split('T')[0]);

            // Select all items by default
            const initialMap: Record<string, boolean> = {};
            data.items.forEach(i => { initialMap[i.id] = true; });
            setItemSelection(initialMap);

        } catch (error: unknown) {
            console.error('Failed to parse receipt:', error);
            const msg = error instanceof Error
                ? error.message
                : 'Failed to connect to the backend parser. Please ensure the MCP server is running.';
            setErrorMessage(msg);
        } finally {
            setIsAnalyzing(false);
        }
    };


    const toggleItem = (itemId: string) => {
        setItemSelection(prev => ({
            ...prev,
            [itemId]: !prev[itemId]
        }));
    };

    // Live Bill-Splitting & Proration Calculations
    const calculations = useMemo(() => {
        if (!breakdown) return {
            selectedSubtotal: 0,
            proratedTax: 0,
            proratedService: 0,
            proratedDiscount: 0,
            payableTotal: 0,
            excludedTotal: 0,
            ratio: 1,
            selectedCount: 0,
            hasAddons: false,
            isVatInclusive: false
        };

        const selectedItems = breakdown.items.filter(item => itemSelection[item.id] !== false);
        const selectedSubtotal = selectedItems.reduce((sum, item) => sum + item.totalPrice, 0);
        const ratio = breakdown.subtotal > 0 ? selectedSubtotal / breakdown.subtotal : 1;

        // Detect whether the items subtotal already includes VAT (e.g. Philippines/EU)
        // or if tax is added on top (e.g. US sales tax).
        const sub = breakdown.subtotal || 0;
        const disc = breakdown.discount || 0;
        const tax = breakdown.tax || 0;
        const sc = breakdown.serviceCharge || 0;
        const tot = breakdown.total || 0;

        // If sub - disc + sc closely equals total, then tax is ALREADY inclusive in the subtotal!
        const diffInclusive = Math.abs((sub - disc + sc) - tot);
        const diffExclusive = Math.abs((sub - disc + tax + sc) - tot);
        const isVatInclusive = tax === 0 || diffInclusive < diffExclusive;

        const proratedDiscount = disc * ratio;
        const proratedService = sc * ratio;
        const proratedTax = tax * ratio;

        // Core principle: Your payable share is ALWAYS the exact proportional share of what was actually paid!
        const payableTotal = Math.round(tot * ratio * 100) / 100;
        const excludedTotal = Math.max(0, tot - payableTotal);

        const hasAddons = (tax > 0) || (sc > 0) || (disc > 0);

        return {
            selectedSubtotal,
            proratedTax,
            proratedService,
            proratedDiscount,
            payableTotal,
            excludedTotal,
            ratio,
            selectedCount: selectedItems.length,
            hasAddons,
            isVatInclusive
        };
    }, [breakdown, itemSelection]);

    const handleSaveTransaction = async () => {
        if (!user || !breakdown) return;
        setIsSaving(true);
        setErrorMessage(null);

        try {
            // 1. Prorate line items proportionally: each item absorbs its fair share of discount and service charge
            const scalingFactor = breakdown.subtotal > 0 ? (breakdown.total / breakdown.subtotal) : 1;
            const selectedItems = breakdown.items
                .filter(item => itemSelection[item.id] !== false)
                .map(item => ({
                    name: item.name,
                    price: item.totalPrice,
                    proratedTotal: Math.round(item.totalPrice * scalingFactor * 100) / 100
                }));

            const finalAmount = selectedItems.length === breakdown.items.length
                ? breakdown.total
                : Math.round(calculations.payableTotal * 100) / 100;

            const selectedAccount = accounts.find(a => a.id === selectedAccountId);

            // 2. Save transaction to Firestore first (instant sub-second response)
            const transactionId = await addTransaction({
                userId: user.uid,
                type: 'expense',
                amount: finalAmount,
                merchant: merchant || breakdown.merchant,
                category: selectedCategoryName,
                account: selectedAccount?.name || 'Cash on Hand',
                accountId: selectedAccountId || undefined,
                date: date ? new Date(`${date}T12:00:00`) : new Date(),
                note: `Receipt: ${merchant} (${calculations.selectedCount} of ${breakdown.items.length} items recorded)`,
                itemizedBreakdown: selectedItems
            });

            // 3. Asynchronously upload receipt photo in background (fire-and-forget patch)
            // This gives uploads the full 25s they need on slow networks without stalling the UI
            if (selectedFile && transactionId) {
                const fileToUpload = selectedFile;
                const fileExt = fileToUpload.name.split('.').pop() || 'jpg';
                const storageRef = ref(storage, `receipts/${user.uid}/${transactionId}_receipt.${fileExt}`);

                uploadBytes(storageRef, fileToUpload)
                    .then(res => getDownloadURL(res.ref))
                    .then(url => updateTransaction(transactionId, { receiptUrl: url }))
                    .catch(err => console.warn('Background receipt photo upload skipped or failed:', err));
            }

            // 4. Create debt records for unselected items assigned to contacts
            const unselectedAssigned = breakdown.items.filter(
                item => itemSelection[item.id] === false && itemAssignments[item.id]
            );

            for (const item of unselectedAssigned) {
                const contactId = itemAssignments[item.id];
                const contact = contacts.find(c => c.id === contactId);
                if (contact && contact.id) {
                    const itemProrated = Math.round(item.totalPrice * scalingFactor * 100) / 100;
                    await addDebtRecord({
                        userId: user.uid,
                        contactId: contact.id,
                        contactName: contact.name,
                        transactionId: transactionId || undefined,
                        type: 'receivable',
                        amount: itemProrated,
                        amountSettled: 0,
                        remainingAmount: itemProrated,
                        status: 'pending',
                        notes: `Receipt share at ${merchant || breakdown.merchant}: ${item.name}`,
                        createdAt: new Date()
                    }).catch(err => console.warn('Could not auto-create debt record for item:', err));
                }
            }

            onTransactionAdded();
            handleClose();
        } catch (error) {
            console.error('Error saving transaction from receipt:', error);
            const msg = error instanceof Error ? error.message : 'Failed to record transaction. Please try again.';
            setErrorMessage(msg);
        } finally {
            setIsSaving(false);
        }
    };

    const handleClose = () => {
        setBreakdown(null);
        setPreviewUrl(null);
        setSelectedFile(null);
        setItemSelection({});
        setItemAssignments({});
        setErrorMessage(null);
        onClose();
    };


    if (!isOpen) return null;

    return (
        <div className="receipt-modal-backdrop" onClick={handleClose}>
            <div className="receipt-modal-container" onClick={(e) => e.stopPropagation()}>
                {/* Header */}
                <div className="receipt-modal-header">
                    <h2>
                        <Sparkles size={22} color="var(--accent-primary)" />
                        Receipt OCR & Bill-Splitting Co-Pilot
                    </h2>
                    <button className="receipt-modal-close" onClick={handleClose}>
                        <X size={20} />
                    </button>
                </div>

                {/* Body */}
                <div className="receipt-modal-content">
                    {errorMessage && (
                        <div style={{
                            padding: '12px 16px',
                            background: '#FEF2F2',
                            border: '1px solid #F87171',
                            borderRadius: '8px',
                            color: '#991B1B',
                            marginBottom: '1rem',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '10px',
                            fontSize: '0.875rem'
                        }}>
                            <AlertCircle size={20} color="#DC2626" style={{ flexShrink: 0 }} />
                            <div>{errorMessage}</div>
                        </div>
                    )}

                    {!breakdown && !isAnalyzing && (
                        <label className="receipt-dropzone">
                            <input
                                type="file"
                                accept="image/*"
                                onChange={handleFileChange}
                                style={{ display: 'none' }}
                            />
                            <UploadCloud size={48} color="var(--accent-primary)" />
                            <div>
                                <h4 style={{ margin: 0, fontWeight: 600 }}>Upload Receipt Image</h4>
                                <p style={{ margin: '4px 0 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                                    PNG, JPG, or HEIC up to 20MB. Gemini 3.8 Flash will itemize lines and calculate taxes.
                                </p>
                            </div>
                        </label>
                    )}

                    {isAnalyzing && (
                        <div className="receipt-analyzing-state">
                            <div className="receipt-spinner" />
                            <div>
                                <h4 style={{ margin: 0, fontWeight: 600 }}>Gemini 3.8 Flash is analyzing receipt...</h4>
                                <p style={{ margin: '4px 0 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                                    Extracting line items, merchant details, and matching categories.
                                </p>
                            </div>
                            {previewUrl && (
                                <img src={previewUrl} alt="Receipt Preview" className="receipt-preview-thumbnail" />
                            )}
                        </div>
                    )}

                    {breakdown && (
                        <>
                            {/* Merchant & Metadata Fields */}
                            <div className="receipt-meta-grid">
                                <div className="receipt-meta-field">
                                    <label>Merchant / Establishment</label>
                                    <input
                                        type="text"
                                        value={merchant}
                                        onChange={(e) => setMerchant(e.target.value)}
                                        placeholder="Merchant Name"
                                    />
                                </div>
                                <div className="receipt-meta-field">
                                    <label>Date</label>
                                    <input
                                        type="date"
                                        value={date}
                                        onChange={(e) => setDate(e.target.value)}
                                    />
                                </div>
                                <div className="receipt-meta-field">
                                    <label>Category</label>
                                    <select
                                        value={selectedCategoryName}
                                        onChange={(e) => setSelectedCategoryName(e.target.value)}
                                    >
                                        {categories.filter(c => c.type === 'expense').map(c => (
                                            <option key={c.id} value={c.name}>{c.name}</option>
                                        ))}
                                    </select>
                                </div>
                                <div className="receipt-meta-field">
                                    <label>Payment Account</label>
                                    <select
                                        value={selectedAccountId}
                                        onChange={(e) => setSelectedAccountId(e.target.value)}
                                    >
                                        {accounts.map(a => (
                                            <option key={a.id} value={a.id}>{a.name} ({a.type})</option>
                                        ))}
                                    </select>
                                </div>
                            </div>

                            {/* VAT & Deductions Info Notice */}
                            {calculations.hasAddons && (
                                <div className="receipt-tax-notice">
                                    <Info size={16} className="receipt-notice-icon" />
                                    <div>
                                        {calculations.isVatInclusive ? (
                                            <span>
                                                <strong>VAT-Inclusive Pricing:</strong> Line items include 12% VAT. Discounts and service charges are proportionally prorated in the summary below.
                                            </span>
                                        ) : (
                                            <span>
                                                <strong>Pre-Tax Pricing:</strong> Line items are listed pre-tax. Taxes, discounts, and service charges are proportionally prorated in the summary below.
                                            </span>
                                        )}
                                    </div>
                                </div>
                            )}

                            {/* Itemized Line Items with Checkboxes */}
                            <div className="receipt-items-container">
                                <div className="receipt-items-header">
                                    <span>Itemized Breakdown ({breakdown.items.length} items)</span>
                                    <span style={{ fontSize: '0.78rem', color: 'var(--accent-primary)' }}>
                                        Check items you paid for
                                    </span>
                                </div>

                                <div>
                                    {breakdown.items.map((item) => {
                                        const isSelected = itemSelection[item.id] !== false;
                                        return (
                                            <div key={item.id} style={{ borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                                                <div
                                                    className={`receipt-item-row ${isSelected ? '' : 'deselected'}`}
                                                    onClick={() => toggleItem(item.id)}
                                                >
                                                    <div className="receipt-item-left">
                                                        {isSelected ? (
                                                            <CheckSquare size={18} color="#10B981" />
                                                        ) : (
                                                            <Square size={18} color="var(--text-muted)" />
                                                        )}
                                                        <div>
                                                            <div className="receipt-item-name">{item.name}</div>
                                                            <div className="receipt-item-details">
                                                                {item.quantity} pc(s) × {formatCurrency(item.unitPrice)} • {item.suggestedCategory}
                                                                {calculations.hasAddons && (
                                                                    <span className="receipt-item-net-badge">
                                                                        {calculations.isVatInclusive ? 'VAT Incl.' : 'Pre-Tax'}
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </div>
                                                    </div>
                                                    <div className="receipt-item-price">
                                                        {formatCurrency(item.totalPrice)}
                                                    </div>
                                                </div>

                                                {!isSelected && contacts.length > 0 && (
                                                    <div className="receipt-item-assign-row" onClick={(e) => e.stopPropagation()}>
                                                        <Users size={14} color="var(--accent-primary)" />
                                                        <span>Friend's Share:</span>
                                                        <select
                                                            value={itemAssignments[item.id] || ''}
                                                            onChange={(e) => setItemAssignments(prev => ({ ...prev, [item.id]: e.target.value }))}
                                                            className="receipt-assign-select"
                                                        >
                                                            <option value="">Do not track as debt</option>
                                                            {contacts.map(c => (
                                                                <option key={c.id} value={c.id}>Track for: {c.name}</option>
                                                            ))}
                                                        </select>
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>

                            {/* Bill-Splitting Summary Box */}
                            <div className="bill-split-summary">
                                <div className="bill-split-row">
                                    <span>Receipt Grand Total:</span>
                                    <span style={{ fontWeight: 600 }}>{formatCurrency(breakdown.total)}</span>
                                </div>

                                {calculations.hasAddons && (
                                    <div className="bill-split-addons">
                                        <div className="bill-split-row sub-row">
                                            <span>Selected Items Subtotal:</span>
                                            <span>{formatCurrency(calculations.selectedSubtotal)}</span>
                                        </div>
                                        {calculations.proratedDiscount > 0 && (
                                            <div className="bill-split-row sub-row discount-row">
                                                <span>Prorated Discount:</span>
                                                <span>-{formatCurrency(calculations.proratedDiscount)}</span>
                                            </div>
                                        )}
                                        {!calculations.isVatInclusive && calculations.proratedTax > 0 && (
                                            <div className="bill-split-row sub-row">
                                                <span>Prorated Tax:</span>
                                                <span>+{formatCurrency(calculations.proratedTax)}</span>
                                            </div>
                                        )}
                                        {calculations.proratedService > 0 && (
                                            <div className="bill-split-row sub-row">
                                                <span>Prorated Service Charge:</span>
                                                <span>+{formatCurrency(calculations.proratedService)}</span>
                                            </div>
                                        )}
                                        {calculations.isVatInclusive && calculations.proratedTax > 0 && (
                                            <div className="bill-split-row sub-row" style={{ fontStyle: 'italic', opacity: 0.85 }}>
                                                <span>VAT (12% included in subtotal):</span>
                                                <span>{formatCurrency(calculations.proratedTax)}</span>
                                            </div>
                                        )}
                                    </div>
                                )}

                                {calculations.excludedTotal > 0 && (
                                    <div className="bill-split-row excluded-row">
                                        <span>Excluded / Shared with Friends:</span>
                                        <span>-{formatCurrency(calculations.excludedTotal)}</span>
                                    </div>
                                )}
                                <div className="bill-split-row total-row">
                                    <span>Your Payable Share ({calculations.selectedCount} of {breakdown.items.length} items):</span>
                                    <span style={{ color: '#10B981' }}>{formatCurrency(calculations.payableTotal)}</span>
                                </div>
                            </div>
                        </>
                    )}
                </div>

                {/* Footer */}
                <div className="receipt-modal-footer">
                    <button className="btn-secondary" onClick={handleClose}>
                        Cancel
                    </button>
                    {breakdown && (
                        <button
                            className="btn-primary"
                            disabled={isSaving || calculations.selectedCount === 0}
                            onClick={handleSaveTransaction}
                            style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                        >
                            <ShoppingBag size={16} />
                            {isSaving ? 'Saving...' : `Record ${formatCurrency(calculations.payableTotal)} Expense`}
                            <ArrowRight size={16} />
                        </button>
                    )}
                </div>
            </div>
        </div>
    );
}
