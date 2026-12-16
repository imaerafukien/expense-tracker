/**
 * @purpose Receipt capture, OCR optical parsing, itemized breakdown verification, and bill splitting modal.
 */

import React, { useState, useEffect, useRef, useMemo } from 'react';

import {
    X,
    UploadCloud,
    Sparkles,
    CheckSquare,
    Square,
    ShoppingBag,
    ArrowRight,
    AlertCircle,
    Info,
    Users,
    AlertTriangle,
    Crown,
    FolderOpen
} from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';
import { useBillSplitting } from '../hooks/useBillSplitting';

import {
    addTransaction,
    updateTransaction,
    addCategory
} from '../firebase/db';
import {
    checkReceiptStorageQuota,
    purgeOldestReceiptPhotos,
    uploadReceiptPhoto,
    type QuotaStatus
} from '../firebase/receiptStorage';
import { api, ApiError } from '../services/api';

import { buildAccountSelectOptions } from '../utils/accountHierarchy';
import {
    buildCategoryTree,
    flattenCategoryTree,
    resolveCategoryHierarchyPath,
    type FlattenedCategoryItem
} from '../utils/categoryTree';
import {
    resolvePreferredLeafAccount,
    writeCachedDefaultAccountId
} from '../utils/defaultAccountPreference';
import { formatCurrency, formatLocalDateToInput } from '../utils/formatters';
import { optimizeReceiptImage } from '../utils/imageOptimizer';
import { buildCanonicalReceiptSplits } from '../utils/receiptToSplitsMapper';
import { isTransactableLeafAccount, resolveReceiptSaveCategories } from '../utils/validators';
import type { ReceiptItem, ReceiptBreakdown } from '../types/receipt';

import { Combobox, type ComboboxOption } from './Combobox';

import './ReceiptScannerModal.css';

export type { ReceiptItem, ReceiptBreakdown };

interface ReceiptScannerModalProps {
    isOpen: boolean;
    onClose: () => void;
    onTransactionAdded: () => void;
    initialFile?: File | null;
}

/**
 * Validates a receipt date semantically to avoid calendar overflows (e.g. 2026-02-31).
 * Falls back to today's local date while flagging isEstimated for user visibility.
 */
function parseReceiptDate(rawDate?: string | null): { dateStr: string; isEstimated: boolean } {
    if (rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
        const [y, m, d] = rawDate.split('-').map(Number);
        const parsed = new Date(Date.UTC(y, m - 1, d));
        if (
            parsed.getUTCFullYear() === y &&
            parsed.getUTCMonth() === m - 1 &&
            parsed.getUTCDate() === d
        ) {
            return { dateStr: rawDate, isEstimated: false };
        }
    }
    return { dateStr: formatLocalDateToInput(), isEstimated: true };
}

/**
 * @purpose Render receipt scanning modal with image optimization, Gemini OCR extraction, item assignment, and bill splitting.
 * @primitive ReceiptScannerModal React component.
 * @sideEffects Uploads image to Firebase Storage, queries Gemini extraction endpoints, and commits transactions.
 */
export default function ReceiptScannerModal({ isOpen, onClose, onTransactionAdded, initialFile }: ReceiptScannerModalProps) {
    const { user } = useAuth();

    // Cached reference data
    const { accounts, categories, contacts, refreshCategories } = useFinancialData();
    const [selectedAccountId, setSelectedAccountId] = useState<string>('');
    const [selectedCategoryId, setSelectedCategoryId] = useState<string>('');
    const [selectedCategoryName, setSelectedCategoryName] = useState<string>('');

    // Bulk Category Suggestion State
    const [bulkSuggestion, setBulkSuggestion] = useState<{
        targetCategory: string;
        targetCategoryId?: string;
        itemIds: string[];
        commonWord: string;
    } | null>(null);

    // Upload & Analysis state
    const [selectedFile, setSelectedFile] = useState<File | null>(null);
    const [previewUrl, setPreviewUrl] = useState<string | null>(null);
    const [compressionProgress, setCompressionProgress] = useState<string | null>(null);
    const [isAnalyzing, setIsAnalyzing] = useState<boolean>(false);
    const [isSaving, setIsSaving] = useState<boolean>(false);
    const [breakdown, setBreakdown] = useState<ReceiptBreakdown | null>(null);
    const [errorMessage, setErrorMessage] = useState<string | null>(null);

    // Form editing state
    const [merchant, setMerchant] = useState<string>('');
    const [date, setDate] = useState<string>('');
    const [isDateEstimated, setIsDateEstimated] = useState<boolean>(false);

    // Quota & Storage lifecycle state
    const [quotaStatus, setQuotaStatus] = useState<QuotaStatus | null>(null);
    const [isPurging, setIsPurging] = useState<boolean>(false);
    const [purgeSuccessMsg, setPurgeSuccessMsg] = useState<string | null>(null);
    const [showUpgradeModal, setShowUpgradeModal] = useState<boolean>(false);

    const [isDragOver, setIsDragOver] = useState(false);
    const [isFilePickerOpen, setIsFilePickerOpen] = useState(false);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const wasOpenRef = useRef(false);
    const needsDefaultResolutionRef = useRef(true);

    // Bill-Splitting Hook: encapsulates selection state, proportional math, debt allocation, and per-item categories
    const {
        itemSelection,
        itemAssignments,
        itemCategories,
        itemCategoryIds,
        toggleItem,
        setItemAssignedContact,
        setItemCategory,
        resetBillSplitting,
        calculations,
        proratedSelectedItems,
        unselectedAssignedItems
    } = useBillSplitting(breakdown, categories);

    // Resolve preferred default leaf account on modal open and when accounts finish loading
    useEffect(() => {
        const justOpened = !wasOpenRef.current && isOpen;
        wasOpenRef.current = isOpen;

        if (!isOpen) {
            needsDefaultResolutionRef.current = true;
            return;
        }

        if (justOpened) {
            needsDefaultResolutionRef.current = true;
        }

        if (accounts.length === 0) {
            return;
        }

        if (needsDefaultResolutionRef.current || !selectedAccountId) {
            needsDefaultResolutionRef.current = false;
            const preferred = resolvePreferredLeafAccount(accounts, { userId: user?.uid });
            const nextId = preferred?.id || '';
            if (nextId !== selectedAccountId) {
                setSelectedAccountId(nextId);
            }
        }
    }, [isOpen, accounts, selectedAccountId, user?.uid]);

    // Check storage quota when modal opens
    useEffect(() => {
        if (isOpen && user) {
            checkReceiptStorageQuota(user.uid)
                .then(status => setQuotaStatus(status))
                .catch(err => console.warn('Could not check storage quota:', err));
        }
    }, [isOpen, user]);

    const handleCreateCategory = async (newCategoryName: string): Promise<string | void> => {
        if (!user) throw new Error('You must be signed in to create a category.');
        try {
            const id = await addCategory({
                userId: user.uid,
                name: newCategoryName,
                type: 'expense'
            });
            if (refreshCategories) {
                await refreshCategories();
            }
            return id;
        } catch (err) {
            console.error('Error creating category permanently:', err);
            setErrorMessage(`Could not create category "${newCategoryName}". Please try again.`);
            throw err;
        }
    };

    const flattenedExpenseCategories = useMemo(() => {
        return flattenCategoryTree(buildCategoryTree(categories, { filterType: 'expense' }));
    }, [categories]);

    const receiptCategoryOptions = useMemo<ComboboxOption[]>(() => {
        if (flattenedExpenseCategories.length === 0) {
            return categories.filter(c => c.type === 'expense').map(c => ({
                id: c.id || c.name,
                label: c.name,
                color: c.color
            }));
        }
        return (flattenedExpenseCategories as FlattenedCategoryItem[]).map((catItem: FlattenedCategoryItem) => {
            const hierarchy = catItem.depth > 0
                ? resolveCategoryHierarchyPath({
                    categoryId: catItem.id,
                    categoryName: catItem.name,
                    categories
                })
                : null;
            return {
                id: catItem.id,
                label: catItem.name,
                sublabel: catItem.depth > 0 ? catItem.fullPath : undefined,
                ancestorPath: hierarchy?.ancestorPath || undefined,
                depth: catItem.depth,
                color: catItem.category.color
            };
        });
    }, [flattenedExpenseCategories, categories]);

    const receiptAccountOptions = useMemo(
        () => buildAccountSelectOptions(accounts, { hasTypeSublabels: true }),
        [accounts]
    );

    const validReceivableItems = useMemo(
        () => unselectedAssignedItems.filter(({ contactId }) => contacts.some(c => c.id === contactId)),
        [unselectedAssignedItems, contacts]
    );

    const displayTotal = useMemo(() => {
        if (!breakdown) return 0;
        const positivePersonalCount = proratedSelectedItems.filter(
            (item) => (Number(item.price) || 0) > 0 || (Number(item.proratedTotal) || 0) > 0
        ).length;
        const positiveReceivableItems = validReceivableItems.filter(
            ({ item, proratedAmount }) => (Number(item.totalPrice) || 0) > 0 || (Number(proratedAmount) || 0) > 0
        );
        const recordedPositiveCount = positivePersonalCount + positiveReceivableItems.length;
        const isFullReceipt =
            recordedPositiveCount > 0 &&
            recordedPositiveCount === breakdown.items.length &&
            Number.isFinite(breakdown.total) &&
            breakdown.total > 0;
        if (isFullReceipt) {
            return Math.round(breakdown.total * 100) / 100;
        }
        const rawReceivableSum = positiveReceivableItems.reduce(
            (sum, i) => sum + Math.max(0, Number(i.proratedAmount) || 0),
            0
        );
        return Math.round(Math.max(0, (Number(calculations.payableTotal) || 0) + rawReceivableSum) * 100) / 100;
    }, [breakdown, proratedSelectedItems, validReceivableItems, calculations.payableTotal]);

    const handleItemCategoryChange = (
        itemId: string,
        itemName: string,
        newCategory: string,
        newCategoryId?: string
    ) => {
        setItemCategory(itemId, newCategory, newCategoryId);
        setErrorMessage(null);

        if (!breakdown?.items || breakdown.items.length <= 1) {
            setBulkSuggestion(null);
            return;
        }

        // Look for significant words with length >= 4 (ignoring common grocery filler words)
        const stopWords = new Set(['with', 'pack', 'pcs', 'piece', 'small', 'medium', 'large', 'mini', 'plus', 'free', 'corp', 'food']);
        const words = itemName
            .replace(/[^a-zA-Z0-9\s]/g, '')
            .split(/\s+/)
            .filter(w => w.length >= 4 && !stopWords.has(w.toLowerCase()));

        for (const word of words) {
            const matchingItems = breakdown.items.filter(
                other =>
                    other.id !== itemId &&
                    other.name.toLowerCase().includes(word.toLowerCase()) &&
                    (itemCategories[other.id] || selectedCategoryName) !== newCategory
            );

            if (matchingItems.length > 0) {
                setBulkSuggestion({
                    targetCategory: newCategory,
                    targetCategoryId: newCategoryId,
                    itemIds: matchingItems.map(m => m.id),
                    commonWord: word
                });
                return;
            }
        }
        setBulkSuggestion(null);
    };

    const processReceiptFile = async (file: File) => {
        if (!file) return;

        // Verify supported receipt image types (supports PNG, JPG, WebP, HEIC)
        if (!file.type.startsWith('image/') && !file.name.toLowerCase().match(/\.(jpe?g|png|webp|heic)$/)) {
            setErrorMessage('Please upload a valid receipt image (JPG, PNG, WebP, or HEIC).');
            return;
        }

        setErrorMessage(null);
        setBreakdown(null);
        setPurgeSuccessMsg(null);
        setCompressionProgress('Optimizing receipt image...');

        try {
            // 1. Aspect-ratio and EXIF-aware image optimization
            const optimized = await optimizeReceiptImage(file);
            setSelectedFile(optimized.file);
            const preview = URL.createObjectURL(optimized.blob);
            setPreviewUrl(preview);
            setCompressionProgress(null);

            // 2. Transmit optimized base64 to Gemini backend
            await analyzeReceipt(optimized.base64, optimized.mimeType);
        } catch (err: unknown) {
            console.error('Image optimization failed, falling back to direct reader:', err);
            setCompressionProgress(null);
            
            // Fallback: standard FileReader if canvas fails
            const reader = new FileReader();
            reader.onload = async (event) => {
                const base64Data = (event.target?.result as string) || '';
                setPreviewUrl(base64Data);
                setSelectedFile(file);
                await analyzeReceipt(base64Data, file.type || 'image/jpeg');
            };
            reader.readAsDataURL(file);
        }
    };

    const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (file) {
            await processReceiptFile(file);
        }
        if (fileInputRef.current) {
            fileInputRef.current.value = '';
        }
    };

    const handleBrowseFiles = async () => {
        // Modern File System Access API (Chromium-based browsers)
        // Returns a Promise that resolves when a file is picked or rejects on user cancel
        if (typeof window !== 'undefined' && 'showOpenFilePicker' in window) {
            try {
                setIsFilePickerOpen(true);
                const picker = (window as unknown as {
                    showOpenFilePicker: (opts: {
                        multiple?: boolean;
                        types?: Array<{ description?: string; accept: Record<string, string[]> }>;
                    }) => Promise<Array<{ getFile: () => Promise<File> }>>;
                }).showOpenFilePicker;

                const handles = await picker({
                    multiple: false,
                    types: [
                        {
                            description: 'Receipt Images',
                            accept: {
                                'image/*': ['.png', '.jpg', '.jpeg', '.webp', '.heic', '.HEIC']
                            }
                        }
                    ]
                });

                if (handles && handles.length > 0) {
                    const file = await handles[0].getFile();
                    if (file) {
                        await processReceiptFile(file);
                    }
                }
            } catch (err: unknown) {
                // When user clicks 'Cancel' or presses Esc, the browser throws a DOMException 'AbortError'
                if (err instanceof DOMException && err.name === 'AbortError') {
                    // Clean cancellation: user dismissed the dialog
                } else {
                    console.error('File picker error:', err);
                }
            } finally {
                setIsFilePickerOpen(false);
            }
        } else {
            // Graceful fallback for browsers without showOpenFilePicker (Firefox / Safari)
            fileInputRef.current?.click();
        }
    };

    // Auto-process file when modal is opened via page-level drag-drop
    useEffect(() => {
        if (isOpen && initialFile) {
            processReceiptFile(initialFile);
        }
        if (!isOpen) {
            setIsFilePickerOpen(false);
            setIsDragOver(false);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, initialFile]);

    const analyzeReceipt = async (base64String: string, mimeType: string) => {
        setIsAnalyzing(true);
        setErrorMessage(null);
        try {
            // Strip data URL prefix if present
            const cleanBase64 = base64String.includes('base64,')
                ? base64String.split('base64,')[1]
                : base64String;

            const categoryNames = Array.from(new Set([
                ...categories.map(c => c.name),
                ...flattenCategoryTree(buildCategoryTree(categories, { filterType: 'expense' }))
                    .filter(item => item.depth > 0)
                    .map(item => item.fullPath)
            ]));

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

            // Semantic date parsing with fallback & warning flag
            const parsedDate = parseReceiptDate(data.date);
            setDate(parsedDate.dateStr);
            setIsDateEstimated(parsedDate.isEstimated);

        } catch (error: unknown) {
            console.error('Failed to parse receipt:', error);
            let msg = 'Failed to connect to the backend parser. Please ensure the MCP server is running.';
            if (error instanceof ApiError) {
                if (error.isTimeout) {
                    msg = 'Receipt parsing timed out. The AI model or network took longer than expected. Please try again.';
                } else if (error.isUnauthorized) {
                    msg = 'Your session has expired. Please refresh the page and log in again.';
                } else {
                    msg = error.message;
                }
            } else if (error instanceof Error) {
                msg = error.message;
            }
            setErrorMessage(msg);
        } finally {
            setIsAnalyzing(false);
        }
    };

    const handleAutoPurge = async () => {
        if (!user) return;
        setIsPurging(true);
        setErrorMessage(null);
        try {
            const result = await purgeOldestReceiptPhotos(user.uid, 5);
            setPurgeSuccessMsg(`Successfully purged ${result.purgedCount} oldest receipt photos. Financial records remain 100% safe!`);
            // Refresh quota
            const updatedQuota = await checkReceiptStorageQuota(user.uid);
            setQuotaStatus(updatedQuota);
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : 'Failed to auto-purge oldest receipts.';
            setErrorMessage(msg);
        } finally {
            setIsPurging(false);
        }
    };

    const handleSaveTransaction = async () => {
        if (!user || !breakdown) return;

        const selectedAccount = accounts.find(a => a.id === selectedAccountId);
        if (!selectedAccount || !isTransactableLeafAccount(selectedAccount, accounts)) {
            setErrorMessage('Please select a valid payment leaf account before saving.');
            return;
        }

        const receivableInputs = validReceivableItems.map(({ item, contactId, proratedAmount }) => {
            const contact = contacts.find(c => c.id === contactId);
            return {
                id: item.id,
                name: item.name,
                quantity: item.quantity,
                rawPrice: item.totalPrice,
                proratedAmount,
                contactId,
                contactName: contact?.name || 'Contact'
            };
        });

        const catResolution = resolveReceiptSaveCategories({
            proratedSelectedItems,
            selectedCategoryName,
            categories,
            hasReceivableItems: receivableInputs.length > 0
        });
        if (!catResolution.isValid) {
            setErrorMessage(catResolution.error || 'Please select a category before saving.');
            return;
        }

        const personalInputs = proratedSelectedItems.map((item, idx) => {
            const resolved = catResolution.itemsWithCategoryIds[idx];
            return {
                id: item.id,
                name: item.name,
                quantity: item.quantity,
                rawPrice: item.price,
                proratedAmount: item.proratedTotal,
                category: resolved?.category || item.category || selectedCategoryName,
                categoryId: resolved?.categoryId || item.categoryId || selectedCategoryId || undefined
            };
        });

        const canonical = buildCanonicalReceiptSplits({
            merchant: merchant || breakdown.merchant,
            totalReceiptItemCount: breakdown.items.length,
            breakdownTotal: breakdown.total,
            personalPayableTotal: calculations.payableTotal,
            personalItems: personalInputs,
            receivableItems: receivableInputs,
            categories,
            fallbackCategoryName: selectedCategoryName
        });

        if (canonical.categorySplits.length === 0 || canonical.finalAmount <= 0) {
            setErrorMessage('Please select at least one positive-amount item or assign a friend share before saving.');
            return;
        }

        setIsSaving(true);
        setErrorMessage(null);

        try {
            let noteText = `Receipt: ${merchant || breakdown.merchant} (${canonical.categorySplits.length} of ${breakdown.items.length} items recorded)`;
            if (canonical.receivableTotal > 0) {
                noteText += ` [Personal: ${formatCurrency(canonical.personalTotal)}, A/R Friends: ${formatCurrency(canonical.receivableTotal)}]`;
            }

            // Atomically save transaction with canonical categorySplits + transactionDetails (omitting legacy itemizedBreakdown)
            const transactionId = await addTransaction({
                userId: user.uid,
                type: 'expense',
                amount: canonical.finalAmount,
                merchant: merchant || breakdown.merchant,
                transactionDetails: canonical.transactionDetails || undefined,
                category: canonical.dominantCategoryName,
                categoryId: canonical.dominantCategoryId,
                account: selectedAccount.name,
                accountId: selectedAccount.id,
                date: date ? new Date(`${date}T12:00:00`) : new Date(),
                note: noteText,
                categorySplits: canonical.categorySplits
            });

            // Asynchronously upload receipt photo in background if quota allows
            if (selectedFile && transactionId) {
                if (quotaStatus && !quotaStatus.allowed) {
                    console.info('[StorageQuota] Storage quota reached; photo upload omitted for free tier limit.');
                } else {
                    uploadReceiptPhoto(user.uid, transactionId, selectedFile)
                        .then(({ downloadUrl, storagePath }) => {
                            updateTransaction(user.uid, transactionId, { receiptUrl: downloadUrl, storagePath });
                        })
                        .catch(err => console.warn('Background receipt photo upload skipped or failed:', err));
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
        setSelectedCategoryId('');
        setSelectedCategoryName('');
        setBulkSuggestion(null);
        resetBillSplitting();
        setErrorMessage(null);
        setCompressionProgress(null);
        setPurgeSuccessMsg(null);
        setIsDateEstimated(false);
        setIsDragOver(false);
        setIsFilePickerOpen(false);
        onClose();
    };

    // Two-stage Escape key dismissal (respects Combobox e.preventDefault() and in-flight operations)
    useEffect(() => {
        if (!isOpen) return;
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !e.defaultPrevented && !isSaving && !isAnalyzing && !isPurging) {
                if (showUpgradeModal) {
                    setShowUpgradeModal(false);
                    return;
                }
                handleClose();
            }
        };
        document.addEventListener('keydown', handleKeyDown);
        return () => document.removeEventListener('keydown', handleKeyDown);
    });

    if (!isOpen) return null;

    return (
        <div
            className="receipt-modal-backdrop"
            onClick={handleClose}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => e.preventDefault()}
        >
            <div
                className="receipt-modal-container"
                onClick={(e) => e.stopPropagation()}
                onDragOver={(e) => {
                    e.preventDefault();
                    if (!breakdown && !isAnalyzing && !compressionProgress && !isFilePickerOpen) {
                        setIsDragOver(true);
                    }
                }}
                onDragLeave={(e) => {
                    e.preventDefault();
                    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                        setIsDragOver(false);
                    }
                }}
                onDrop={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setIsDragOver(false);
                    if (isFilePickerOpen) {
                        return;
                    }
                    if (!breakdown && !isAnalyzing && !compressionProgress) {
                        const file = e.dataTransfer.files?.[0];
                        if (file) {
                            processReceiptFile(file);
                        }
                    }
                }}
            >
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
                    {/* Error Banner */}
                    {errorMessage && (
                        <div
                            role="alert"
                            style={{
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

                    {/* Storage Quota Warning Banner */}
                    {quotaStatus && quotaStatus.requiresPurge && (
                        <div style={{
                            padding: '12px 16px',
                            background: '#FFFBEB',
                            border: '1px solid #FCD34D',
                            borderRadius: '8px',
                            color: '#92400E',
                            marginBottom: '1rem',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '8px',
                            fontSize: '0.875rem'
                        }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 600 }}>
                                <AlertTriangle size={18} color="#D97706" />
                                <span>Free Storage Limit Reached ({quotaStatus.currentCount}/{quotaStatus.maxCount} receipt photos)</span>
                            </div>
                            <p style={{ margin: 0, fontSize: '0.8rem', color: '#78350F' }}>
                                Your transactions and itemized breakdowns are always preserved. Auto-delete your 5 oldest receipt photos to save this new photo, or upgrade to Pro for higher limits.
                            </p>
                            <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
                                <button
                                    type="button"
                                    onClick={handleAutoPurge}
                                    disabled={isPurging}
                                    style={{
                                        padding: '6px 12px',
                                        background: '#D97706',
                                        color: '#FFFFFF',
                                        border: 'none',
                                        borderRadius: '6px',
                                        fontSize: '0.8rem',
                                        fontWeight: 600,
                                        cursor: isPurging ? 'not-allowed' : 'pointer'
                                    }}
                                >
                                    {isPurging ? 'Purging 5 Oldest...' : 'Auto-Purge 5 Oldest & Continue'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setShowUpgradeModal(true)}
                                    style={{
                                        padding: '6px 12px',
                                        background: 'transparent',
                                        color: '#92400E',
                                        border: '1px solid #D97706',
                                        borderRadius: '6px',
                                        fontSize: '0.8rem',
                                        fontWeight: 600,
                                        cursor: 'pointer'
                                    }}
                                >
                                    Upgrade Plan (Coming Soon)
                                </button>
                            </div>
                        </div>
                    )}

                    {/* Purge Success Banner */}
                    {purgeSuccessMsg && (
                        <div style={{
                            padding: '10px 14px',
                            background: '#ECFDF5',
                            border: '1px solid #6EE7B7',
                            borderRadius: '8px',
                            color: '#065F46',
                            marginBottom: '1rem',
                            fontSize: '0.85rem'
                        }}>
                            ✅ {purgeSuccessMsg}
                        </div>
                    )}

                    {/* Persistent hidden file input so native dialog events never disconnect */}
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept="image/*,.heic,.HEIC"
                        onChange={handleFileChange}
                        style={{ display: 'none' }}
                    />

                    {/* Dropzone with Drag & Drop */}
                    {!breakdown && !isAnalyzing && !compressionProgress && (
                        <div
                            className={`receipt-dropzone ${isDragOver && !isFilePickerOpen ? 'drag-active' : ''} ${isFilePickerOpen ? 'picker-active' : ''}`}
                            onDragEnter={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                if (!isFilePickerOpen) {
                                    setIsDragOver(true);
                                }
                            }}
                            onDragOver={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                if (!isFilePickerOpen) {
                                    setIsDragOver(true);
                                }
                            }}
                            onDragLeave={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                                    setIsDragOver(false);
                                }
                            }}
                            onDrop={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                setIsDragOver(false);
                                if (isFilePickerOpen) {
                                    return;
                                }
                                if (fileInputRef.current) {
                                    fileInputRef.current.value = '';
                                }
                                const file = e.dataTransfer.files?.[0];
                                if (file) {
                                    processReceiptFile(file);
                                }
                            }}
                        >
                            {isFilePickerOpen ? (
                                <>
                                    <div className="receipt-dropzone-badge">
                                        <span className="picker-pulse-dot" />
                                        File browser open
                                    </div>
                                    <FolderOpen size={44} color="#60a5fa" />
                                    <div>
                                        <h4 style={{ margin: 0, fontWeight: 600, color: '#93c5fd' }}>
                                            Selecting receipt file from computer...
                                        </h4>
                                        <p style={{ margin: '4px 0 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                                            Drag & drop is paused while the file browser is active. Complete your selection or cancel to resume.
                                        </p>
                                    </div>
                                    <button
                                        type="button"
                                        className="receipt-browse-btn"
                                        disabled
                                        style={{ opacity: 0.6, cursor: 'not-allowed' }}
                                    >
                                        <FolderOpen size={16} />
                                        Browser Open...
                                    </button>
                                </>
                            ) : (
                                <>
                                    <UploadCloud size={44} color={isDragOver ? 'var(--accent-secondary)' : 'var(--accent-primary)'} />
                                    <div>
                                        <h4 style={{ margin: 0, fontWeight: 600 }}>
                                            {isDragOver ? 'Drop receipt photo here!' : 'Drag & Drop Receipt Image'}
                                        </h4>
                                        <p style={{ margin: '4px 0 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                                            Drag directly from your desktop or folder anywhere into this window
                                        </p>
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: '4px 0' }}>
                                        <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>or</span>
                                        <button
                                            type="button"
                                            className="receipt-browse-btn"
                                            onClick={handleBrowseFiles}
                                        >
                                            <FolderOpen size={16} />
                                            Browse Files
                                        </button>
                                    </div>
                                    <span className="receipt-dropzone-hint">
                                        Supports PNG, JPG, WebP, or HEIC
                                    </span>
                                </>
                            )}
                        </div>
                    )}

                    {/* Image Optimization / Compression Progress State */}
                    {compressionProgress && (
                        <div className="receipt-analyzing-state">
                            <div className="receipt-spinner" />
                            <div>
                                <h4 style={{ margin: 0, fontWeight: 600 }}>{compressionProgress}</h4>
                                <p style={{ margin: '4px 0 0 0', fontSize: '0.85rem', color: 'var(--text-muted)' }}>
                                    Downscaling photo for fast upload while preserving monospace text readability...
                                </p>
                            </div>
                        </div>
                    )}

                    {/* Analysis Progress State */}
                    {isAnalyzing && (
                        <div className="receipt-analyzing-state">
                            <div className="receipt-spinner" />
                            <div>
                                <h4 style={{ margin: 0, fontWeight: 600 }}>Gemini is analyzing receipt...</h4>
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
                                        onChange={(e) => {
                                            setDate(e.target.value);
                                            setIsDateEstimated(false);
                                        }}
                                    />
                                    {isDateEstimated && (
                                        <span style={{ fontSize: '0.75rem', color: '#D97706', marginTop: '2px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                            ⚠️ Date unreadable from receipt; defaulted to today. Please verify.
                                        </span>
                                    )}
                                </div>
                                <div className="receipt-meta-field">
                                    <label>Category</label>
                                    <Combobox
                                        value={selectedCategoryId || selectedCategoryName}
                                        onChange={(val, opt) => {
                                            setSelectedCategoryId(opt?.id || val);
                                            setSelectedCategoryName(opt?.label || val);
                                            setErrorMessage(null);
                                        }}
                                        options={receiptCategoryOptions}
                                        placeholder="Select or type category..."
                                        hasCreateAction={true}
                                        onCreate={handleCreateCategory}
                                        createPromptPrefix="Create category"
                                    />
                                </div>
                                <div className="receipt-meta-field">
                                    <label>Payment Account</label>
                                    <Combobox
                                        value={selectedAccountId}
                                        onChange={(val) => {
                                            setSelectedAccountId(val);
                                            const found = accounts.find(a => a.id === val);
                                            if (found?.id && isTransactableLeafAccount(found, accounts)) {
                                                writeCachedDefaultAccountId(user?.uid, found.id);
                                            }
                                        }}
                                        options={receiptAccountOptions}
                                        placeholder="Select payment account..."
                                        hasCreateAction={false}
                                    />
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

                                {/* Smart Bulk Category Suggestion Banner */}
                                {bulkSuggestion && (
                                    <div className="receipt-bulk-suggestion-banner">
                                        <span>
                                            💡 Apply <strong>"{bulkSuggestion.targetCategory}"</strong> to {bulkSuggestion.itemIds.length} other item{bulkSuggestion.itemIds.length > 1 ? 's' : ''} containing <em>"{bulkSuggestion.commonWord}"</em>?
                                        </span>
                                        <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
                                            <button
                                                type="button"
                                                className="btn-primary"
                                                style={{ padding: '3px 8px', fontSize: '0.74rem' }}
                                                onClick={() => {
                                                    bulkSuggestion.itemIds.forEach(id =>
                                                        setItemCategory(id, bulkSuggestion.targetCategory, bulkSuggestion.targetCategoryId)
                                                    );
                                                    setBulkSuggestion(null);
                                                }}
                                            >
                                                Apply
                                            </button>
                                            <button
                                                type="button"
                                                className="btn-secondary"
                                                style={{ padding: '3px 8px', fontSize: '0.74rem' }}
                                                onClick={() => setBulkSuggestion(null)}
                                            >
                                                Dismiss
                                            </button>
                                        </div>
                                    </div>
                                )}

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
                                                            <div className="receipt-item-details" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '4px' }}>
                                                                <span>{item.quantity} pc(s) × {formatCurrency(item.unitPrice)} •</span>
                                                                <div
                                                                    className="receipt-item-combobox-wrap"
                                                                    onClick={(e) => e.stopPropagation()}
                                                                >
                                                                    <Combobox
                                                                        className="receipt-item-combobox"
                                                                        value={itemCategoryIds[item.id] || itemCategories[item.id] || selectedCategoryId || selectedCategoryName}
                                                                        onChange={(val, opt) => {
                                                                            handleItemCategoryChange(
                                                                                item.id,
                                                                                item.name,
                                                                                opt?.label || val,
                                                                                opt?.id || (val ? val : undefined)
                                                                            );
                                                                        }}
                                                                        options={receiptCategoryOptions}
                                                                        placeholder="Select category..."
                                                                        hasCreateAction={true}
                                                                        onCreate={handleCreateCategory}
                                                                        createPromptPrefix="Create category"
                                                                    />
                                                                </div>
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
                                                            onChange={(e) => setItemAssignedContact(item.id, e.target.value)}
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
                            disabled={isSaving || (calculations.selectedCount === 0 && validReceivableItems.length === 0)}
                            onClick={handleSaveTransaction}
                            style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}
                        >
                            <ShoppingBag size={16} />
                            {isSaving
                                ? 'Saving...'
                                : validReceivableItems.length > 0
                                    ? `Record ${formatCurrency(displayTotal)} Paid`
                                    : `Record ${formatCurrency(displayTotal)} Expense`}
                            <ArrowRight size={16} />
                        </button>
                    )}
                </div>
            </div>

            {/* Upgrade Preview Modal */}
            {showUpgradeModal && (
                <div
                    style={{
                        position: 'fixed',
                        inset: 0,
                        backgroundColor: 'rgba(0, 0, 0, 0.6)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        zIndex: 9999
                    }}
                    onClick={() => setShowUpgradeModal(false)}
                >
                    <div
                        style={{
                            background: 'var(--bg-card, #1E293B)',
                            border: '1px solid var(--border-color, #334155)',
                            borderRadius: '12px',
                            padding: '24px',
                            maxWidth: '440px',
                            width: '90%',
                            color: '#F8FAFC'
                        }}
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
                            <Crown size={24} color="#F59E0B" />
                            <h3 style={{ margin: 0 }}>Pro Plan (Coming Soon)</h3>
                        </div>
                        <p style={{ fontSize: '0.9rem', color: '#94A3B8', lineHeight: 1.5 }}>
                            Upgrade to Pro to expand your personal finance capabilities:
                        </p>
                        <ul style={{ fontSize: '0.875rem', color: '#CBD5E1', paddingLeft: '20px', lineHeight: 1.8 }}>
                            <li><strong>2,000 Receipt Photos</strong> in high resolution</li>
                            <li><strong>250 AI Scans</strong> per week (up from 30)</li>
                            <li><strong>1,000 Copilot Interactions</strong> per week</li>
                            <li>Priority Gemini OCR vision inference</li>
                        </ul>
                        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '20px' }}>
                            <button
                                type="button"
                                className="btn-primary"
                                onClick={() => setShowUpgradeModal(false)}
                            >
                                Got it
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
