/**
 * @purpose Interactive slide-over drawer providing Gemini Financial Copilot conversations, staged action approvals, and receipt analysis.
 */

import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';

import {
    Sparkles,
    X,
    Send,
    Bot,
    RotateCcw,
    ShieldAlert,
    CheckCircle2,
    XCircle,
    Terminal,
    User,
    ArrowUpRight,
    TrendingUp,
    Wallet,
    Users,
    Clock
} from 'lucide-react';

import { useAuth } from '../context/AuthContext';
import { useFinancialData } from '../context/FinancialDataContext';

import type { Account } from '../firebase/db';
import { api, ApiError, type StagedActionDto } from '../services/api';

import { getLeafAccounts } from '../utils/accountHierarchy';
import { resolveCopilotReceiptStaging } from '../utils/validators';
import { buildVoiceHints } from '../utils/voiceHints';
import { AI_MODEL_DISPLAY_NAME } from '../constants/ai';

import CopilotMarkdown from './CopilotMarkdown';
import { VoiceInputButton } from './VoiceInputButton';
import { ReceiptCaptureButton } from './ReceiptCaptureButton';

import './AiChatDrawer.css';

interface Message {
    role: 'user' | 'model';
    text: string;
    toolsExecuted?: string[];
    stagedAction?: StagedActionDto;
    retryPrompt?: string;
    timestamp?: number;
}

const VOICE_DUPLICATE_WINDOW_MS = 1500;

interface AiChatDrawerProps {
    isOpen: boolean;
    onClose: () => void;
    initialPrompt?: string;
    onPromptConsumed?: () => void;
    autoRecordVoice?: boolean;
    onAutoRecordConsumed?: () => void;
    autoSubmitVoice?: boolean;
    onAutoSubmitConsumed?: () => void;
}

const INITIAL_MESSAGE: Message = {
    role: 'model',
    text: 'Hello! I am your **Financial Copilot** powered by Gemini and ADK. You can ask me about your spending breakdown, account hierarchies, recent transactions, or manage debts and IOUs.'
};

interface QuickStarter {
    category: string;
    icon: React.ComponentType<{ size: number; className?: string }>;
    queries: string[];
}

const QUICK_STARTERS: QuickStarter[] = [
    {
        category: 'Spending & Cash Flow',
        icon: TrendingUp,
        queries: [
            'How much did I spend this month?',
            'Compare spending to last month',
            'What was my highest expense?'
        ]
    },
    {
        category: 'Accounts & Net Worth',
        icon: Wallet,
        queries: [
            'Show my account balances',
            'What is my total net worth?'
        ]
    },
    {
        category: 'Debts & Repayments',
        icon: Users,
        queries: [
            'Who owes me money right now?',
            'Show my pending debts and payables'
        ]
    }
];

function getAccountDisplayName(account: Account, accounts: Account[]): string {
    if (account.parentAccountId) {
        const parent = accounts.find(a => a.id === account.parentAccountId);
        if (parent) {
            return `${parent.name} - ${account.name}`;
        }
    }
    return account.name;
}

/**
 * @purpose Render slide-out AI assistant drawer handling multi-turn chats, tool executions, and staged mutation confirmations.
 * @primitive AiChatDrawer React component.
 * @sideEffects Interacts with /api/ai/chat, executes staged database mutations, and accesses session storage.
 */
export default function AiChatDrawer({
    isOpen,
    onClose,
    initialPrompt,
    onPromptConsumed,
    autoRecordVoice = false,
    onAutoRecordConsumed,
    autoSubmitVoice = false,
    onAutoSubmitConsumed
}: AiChatDrawerProps) {
    const { user } = useAuth();
    const { accounts, categories } = useFinancialData();
    const storageKey = `expense_copilot_chat_${user?.uid || 'guest'}`;

    // Acoustic context hints from user accounts and categories
    const hints = useMemo(() => buildVoiceHints(accounts, categories), [accounts, categories]);

    const [receiptAccountId, setReceiptAccountId] = useState<string>('');
    const leafAccounts = useMemo(() => getLeafAccounts(accounts), [accounts]);
    const defaultLeafAccountId = useMemo(() => leafAccounts.find(a => a.isDefault)?.id || '', [leafAccounts]);
    const effectiveReceiptAccountId = receiptAccountId || defaultLeafAccountId;

    const pendingPreviewUrlRef = useRef<string | null>(null);

    const revokePendingPreview = useCallback(() => {
        if (pendingPreviewUrlRef.current) {
            URL.revokeObjectURL(pendingPreviewUrlRef.current);
            pendingPreviewUrlRef.current = null;
        }
    }, []);

    const [pendingReceipt, setPendingReceipt] = useState<{
        file: File;
        previewUrl: string;
        base64Data: string;
    } | null>(null);
    const [isProcessingReceipt, setIsProcessingReceipt] = useState<boolean>(false);

    const [messages, setMessages] = useState<Message[]>(() => {
        try {
            const stored = sessionStorage.getItem(storageKey);
            if (stored) {
                const parsed = JSON.parse(stored);
                if (Array.isArray(parsed) && parsed.length > 0) return parsed;
            }
        } catch {
            // ignore storage parsing errors
        }
        return [INITIAL_MESSAGE];
    });

    const [input, setInput] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [actionInProgress, setActionInProgress] = useState<string | null>(null);
    const messagesEndRef = useRef<HTMLDivElement>(null);
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    // Keep stable references to state accessed in async callbacks to prevent hook recreation cycles
    const messagesRef = useRef(messages);
    messagesRef.current = messages;

    const isLoadingRef = useRef(isLoading);
    isLoadingRef.current = isLoading;

    // Track the last consumed prompt, recent voice transcript, and manual mic clicks
    const handledPromptRef = useRef<string | null>(null);
    const lastVoiceTranscriptRef = useRef<{ text: string; timestamp: number } | null>(null);
    const manualVoiceTriggerRef = useRef(false);

    // Auto-scroll to bottom of chat
    const scrollToBottom = useCallback((smooth = true) => {
        messagesEndRef.current?.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto' });
    }, []);

    // Persist chat history to sessionStorage whenever messages update
    useEffect(() => {
        try {
            sessionStorage.setItem(storageKey, JSON.stringify(messages));
        } catch {
            // ignore storage quota errors
        }
    }, [messages, storageKey]);

    // Reconcile pending staged actions against server TTL when drawer opens or mounts
    useEffect(() => {
        if (!isOpen || !user) return;

        let isMounted = true;
        api.getStagedActions(user)
            .then(res => {
                if (!isMounted || !res.success) return;
                const activeIds = new Set(res.stagedActions.map(a => a.id));
                const now = Date.now();

                setMessages(prev => {
                    let changed = false;
                    const updated = prev.map(m => {
                        if (m.stagedAction && m.stagedAction.status === 'pending') {
                            const isStillActive = activeIds.has(m.stagedAction.id);
                            const isPastTtl = m.stagedAction.expiresAt && new Date(m.stagedAction.expiresAt).getTime() <= now;
                            if (!isStillActive || isPastTtl) {
                                changed = true;
                                return {
                                    ...m,
                                    stagedAction: {
                                        ...m.stagedAction,
                                        status: 'expired' as const
                                    }
                                };
                            }
                        }
                        return m;
                    });
                    return changed ? updated : prev;
                });
            })
            .catch(err => {
                console.warn('[AiChatDrawer] Failed to reconcile staged actions:', err);
            });

        return () => {
            isMounted = false;
        };
    }, [isOpen, user]);

    useEffect(() => {
        if (isOpen) {
            scrollToBottom();
            // Focus textarea when opened
            setTimeout(() => {
                textareaRef.current?.focus();
            }, 150);
        }
    }, [isOpen, scrollToBottom]);

    useEffect(() => {
        scrollToBottom();
    }, [messages, isLoading, scrollToBottom]);

    const handleResetChat = () => {
        setMessages([INITIAL_MESSAGE]);
        try {
            sessionStorage.removeItem(storageKey);
        } catch {
            // ignore
        }
        setTimeout(() => textareaRef.current?.focus(), 50);
    };

    const handleConfirmStagedAction = async (actionId: string) => {
        const targetMsg = messages.find(m => m.stagedAction?.id === actionId);
        const description = targetMsg?.stagedAction?.description || 'Action';
        setActionInProgress(actionId);

        try {
            await api.confirmAction(actionId, user);
            setMessages(prev => prev.map(m => {
                if (m.stagedAction?.id === actionId) {
                    return {
                        ...m,
                        stagedAction: {
                            ...m.stagedAction,
                            status: 'confirmed'
                        }
                    };
                }
                return m;
            }));
            setMessages(prev => [
                ...prev,
                {
                    role: 'model',
                    text: `✅ **Confirmed and executed:** ${description}`
                }
            ]);
        } catch (error: unknown) {
            console.error('Error confirming staged action:', error);
            const errText = error instanceof Error ? error.message : 'Failed to confirm action.';
            setMessages(prev => [
                ...prev,
                {
                    role: 'model',
                    text: `⚠️ **Error confirming action:** ${errText}`
                }
            ]);
        } finally {
            setActionInProgress(null);
        }
    };

    const handleCancelStagedAction = async (actionId: string) => {
        setActionInProgress(actionId);
        try {
            await api.cancelAction(actionId, user);
            setMessages(prev => prev.map(m => {
                if (m.stagedAction?.id === actionId) {
                    return {
                        ...m,
                        stagedAction: {
                            ...m.stagedAction,
                            status: 'cancelled'
                        }
                    };
                }
                return m;
            }));
            setMessages(prev => [
                ...prev,
                {
                    role: 'model',
                    text: 'Action cancelled.'
                }
            ]);
        } catch (error: unknown) {
            console.error('Error cancelling staged action:', error);
            const errText = error instanceof Error ? error.message : 'Failed to cancel action.';
            setMessages(prev => [
                ...prev,
                {
                    role: 'model',
                    text: `⚠️ **Error cancelling action:** ${errText}`
                }
            ]);
        } finally {
            setActionInProgress(null);
        }
    };

    const sendUserMessage = useCallback(async (rawText: string) => {
        const userText = rawText.trim();
        if (!userText || isLoadingRef.current) return;

        isLoadingRef.current = true;
        if (autoSubmitVoice) {
            onAutoSubmitConsumed?.();
        }
        const currentMessages = messagesRef.current;
        const updatedMessages: Message[] = [...currentMessages, { role: 'user', text: userText, timestamp: Date.now() }];
        setMessages(updatedMessages);
        setInput('');
        setIsLoading(true);

        if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
        }

        try {
            // Prepare history payload: filter out warning/error notices and take sliding window of last 20 messages
            const historyPayload = currentMessages
                .filter(m => !m.text.startsWith('⚠️'))
                .slice(-20)
                .map(m => ({
                    role: m.role,
                    text: m.text
                }));

            // Send to centralized API client with Bearer auth token
            const data = await api.chat({
                history: historyPayload,
                message: userText
            }, user);

            const replyText = data.reply || 'Action processed.';
            const tools = data.toolCallsExecuted || [];

            // If any staged actions were auto-resolved in Firestore (e.g. user confirmed via chat text),
            // update prior messages containing those staged actions so their buttons are disabled and marked confirmed.
            const resolvedIds = new Set(data.resolvedActionIds || []);
            const finalUpdatedMessages = updatedMessages.map(m => {
                let next = m.retryPrompt ? { ...m, retryPrompt: undefined } : m;
                if (next.stagedAction && (resolvedIds.has(next.stagedAction.id) || (data.resolvedActionIds && data.resolvedActionIds.length > 0 && next.stagedAction.status === 'pending'))) {
                    next = {
                        ...next,
                        stagedAction: {
                            ...next.stagedAction,
                            status: 'confirmed' as const
                        }
                    };
                }
                return next;
            });

            setMessages([...finalUpdatedMessages, {
                role: 'model',
                text: replyText,
                toolsExecuted: tools,
                stagedAction: data.stagedAction,
                timestamp: Date.now()
            }]);
        } catch (error: unknown) {
            console.error('Chat error:', error);
            let errText = 'Sorry, I encountered an issue connecting to the AI co-pilot service.';
            let retryPrompt: string | undefined;
            if (error instanceof ApiError) {
                if (error.isTimeout) {
                    errText = 'The AI co-pilot request timed out. Tap Retry message below to send it again.';
                    retryPrompt = userText;
                } else if (error.status === 429) {
                    errText = error.message || 'The AI co-pilot is temporarily busy (rate limit). Wait a moment and tap Retry message.';
                    retryPrompt = userText;
                } else if (error.isUnauthorized) {
                    errText = 'Your session has expired. Please refresh the page and log in again.';
                } else {
                    errText = error.message;
                }
            } else if (error instanceof Error) {
                errText = error.message;
            }
            setMessages([...updatedMessages, { role: 'model', text: `⚠️ ${errText}`, retryPrompt, timestamp: Date.now() }]);
        } finally {
            isLoadingRef.current = false;
            setIsLoading(false);
        }
    }, [user, autoSubmitVoice, onAutoSubmitConsumed]);

    const handleRetryMessage = useCallback((msgIndex: number, prompt: string) => {
        if (isLoadingRef.current) return;
        const current = messagesRef.current;
        const hasOrphanedUserTurn =
            msgIndex > 0 &&
            current[msgIndex - 1]?.role === 'user' &&
            current[msgIndex - 1]?.text.trim() === prompt.trim();

        const cleanedMessages = current.reduce<Message[]>((acc, m, idx) => {
            if (hasOrphanedUserTurn && idx === msgIndex - 1) {
                return acc;
            }
            if (idx === msgIndex) {
                acc.push({ ...m, retryPrompt: undefined });
                return acc;
            }
            acc.push(m);
            return acc;
        }, []);

        messagesRef.current = cleanedMessages;
        setMessages(cleanedMessages);
        void sendUserMessage(prompt);
    }, [sendUserMessage]);

    const handleVoiceTranscribed = (text: string) => {
        const trimmed = text.trim();
        if (!trimmed) return;

        const isManualTrigger = manualVoiceTriggerRef.current;
        manualVoiceTriggerRef.current = false;

        if (autoSubmitVoice) {
            onAutoSubmitConsumed?.();
        }

        const now = Date.now();
        const lastVoice = lastVoiceTranscriptRef.current;
        if (lastVoice && lastVoice.text === trimmed && now - lastVoice.timestamp < VOICE_DUPLICATE_WINDOW_MS) {
            return;
        }
        lastVoiceTranscriptRef.current = { text: trimmed, timestamp: now };

        if (autoSubmitVoice && !isManualTrigger && !input.trim() && !pendingReceipt && !isLoadingRef.current) {
            sendUserMessage(trimmed);
            return;
        }

        setInput(prev => (prev ? `${prev} ${text}` : text));
        setTimeout(() => {
            if (textareaRef.current) {
                textareaRef.current.focus();
                textareaRef.current.style.height = 'auto';
                textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 120)}px`;
            }
        }, 50);
    };

    const handleReceiptCaptured = (file: File) => {
        revokePendingPreview();
        const previewUrl = URL.createObjectURL(file);
        pendingPreviewUrlRef.current = previewUrl;
        const reader = new FileReader();
        reader.onloadend = () => {
            if (typeof reader.result === 'string') {
                setPendingReceipt({
                    file,
                    previewUrl,
                    base64Data: reader.result
                });
            }
        };
        reader.readAsDataURL(file);
    };

    const handleRemovePendingReceipt = () => {
        revokePendingPreview();
        setPendingReceipt(null);
        setReceiptAccountId('');
    };

    const handleProcessReceipt = async (targetReceiptParam?: { file: File; previewUrl: string; base64Data: string } | null) => {
        const target = targetReceiptParam || pendingReceipt;
        if (!target || isLoadingRef.current || isProcessingReceipt) return;

        const selectedAccount = leafAccounts.find(a => a.id === effectiveReceiptAccountId);
        if (!selectedAccount) return;

        setIsProcessingReceipt(true);
        setIsLoading(true);

        const userPrompt = input.trim();
        const displayPrompt = userPrompt
            ? `[Receipt: ${target.file.name}]\n${userPrompt}`
            : `[Receipt: ${target.file.name}] Please scan and extract items from this receipt.`;

        const userMessage: Message = {
            role: 'user',
            text: displayPrompt,
            timestamp: Date.now()
        };

        const updatedMessages: Message[] = [...messagesRef.current, userMessage];
        setMessages(updatedMessages);
        setInput('');
        setPendingReceipt(null);
        revokePendingPreview();
        if (textareaRef.current) {
            textareaRef.current.style.height = 'auto';
        }

        try {
            const categoryNames = categories.map(c => c.name);
            const res = await api.parseReceipt({
                imageBase64: target.base64Data,
                mimeType: target.file.type || 'image/jpeg',
                userCategories: categoryNames
            }, user);

            const breakdown = res.breakdown;
            const curr = breakdown.currency === 'USD' ? '$' : '₱';
            const itemsList = (breakdown.items || []).map(item => {
                const categoryTag = item.suggestedCategory?.trim()
                    ? ` *[${item.suggestedCategory.trim()}]*`
                    : ' *[Uncategorized]*';
                return `- **${item.name}** (${item.quantity}x @ ${curr}${item.unitPrice.toFixed(2)}) → **${curr}${item.totalPrice.toFixed(2)}**${categoryTag}`;
            }).join('\n');

            const baseMarkdown = `### 🧾 Receipt Extracted: **${breakdown.merchant || 'Store'}**
**Date:** ${breakdown.date || 'Today'}  
**Currency:** ${breakdown.currency || 'PHP'}

${itemsList ? `**Line Items:**\n${itemsList}\n\n` : ''}**Subtotal:** ${curr}${breakdown.subtotal?.toFixed(2) || '0.00'}  
${breakdown.discount ? `**Discounts:** -${curr}${breakdown.discount.toFixed(2)}  \n` : ''}${breakdown.tax ? `**Tax (VAT):** ${curr}${breakdown.tax.toFixed(2)}  \n` : ''}${breakdown.serviceCharge ? `**Service Charge:** ${curr}${breakdown.serviceCharge.toFixed(2)}  \n` : ''}**Grand Total:** **${curr}${breakdown.total?.toFixed(2) || '0.00'}**`;

            const stagingResolution = resolveCopilotReceiptStaging({
                items: breakdown.items || [],
                categories,
                totalAmount: breakdown.total
            });

            if (stagingResolution.canAutoStage && stagingResolution.dominantCategoryName) {
                const category = stagingResolution.dominantCategoryName;
                const accountDisplayName = getAccountDisplayName(selectedAccount, accounts);
                const markdown = `${baseMarkdown}\n\n*I have staged this transaction for you. Please confirm to record it in your ledger:*`;

                const stagePayload: Record<string, unknown> = {
                    type: 'expense',
                    amount: breakdown.total,
                    merchant: breakdown.merchant || 'Receipt Expense',
                    ...(stagingResolution.transactionDetails ? { transactionDetails: stagingResolution.transactionDetails } : {}),
                    date: breakdown.date || new Date().toISOString().split('T')[0],
                    category,
                    ...(stagingResolution.dominantCategoryId ? { categoryId: stagingResolution.dominantCategoryId } : {}),
                    account: accountDisplayName,
                    categorySplits: stagingResolution.categorySplits
                };

                const stageRes = await api.stageAction({
                    actionType: 'add_transaction',
                    payload: stagePayload,
                    description: `Record ₱${breakdown.total.toFixed(2)} expense at ${breakdown.merchant || 'Receipt'} · ${category} · paid with ${accountDisplayName}`
                }, user);

                const modelMessage: Message = {
                    role: 'model',
                    text: markdown,
                    toolsExecuted: ['parse_receipt_vision', 'stage_action'],
                    stagedAction: stageRes.stagedAction,
                    timestamp: Date.now()
                };

                setMessages([...updatedMessages, modelMessage]);
            } else {
                const missingPrompt = stagingResolution.unmatchedItemNames.length > 0
                    ? `I couldn't match all receipt items to your categories (${stagingResolution.unmatchedItemNames.join(', ')}). Reply with the category for the missing item(s) and I'll stage it for confirmation.`
                    : `I couldn't match this receipt to one of your categories. Reply with the category (and I'll stage it for confirmation).`;
                const markdown = `${baseMarkdown}\n\n*${missingPrompt}*`;

                const modelMessage: Message = {
                    role: 'model',
                    text: markdown,
                    toolsExecuted: ['parse_receipt_vision'],
                    timestamp: Date.now()
                };

                setMessages([...updatedMessages, modelMessage]);
            }
        } catch (err: unknown) {
            console.error('[AiChatDrawer] Receipt processing error:', err);
            let msg = 'Failed to analyze receipt image.';
            if (err instanceof ApiError) {
                msg = err.message;
            } else if (err instanceof Error) {
                msg = err.message;
            }
            setMessages([
                ...updatedMessages,
                {
                    role: 'model',
                    text: `⚠️ **Receipt OCR Error:** ${msg}`,
                    timestamp: Date.now()
                }
            ]);
        } finally {
            setIsProcessingReceipt(false);
            setIsLoading(false);
            setReceiptAccountId('');
        }
    };

    const handleFormSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        if (pendingReceipt) {
            if (!effectiveReceiptAccountId) return;
            handleProcessReceipt();
        } else {
            sendUserMessage(input);
        }
    };

    const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            if (pendingReceipt) {
                if (!effectiveReceiptAccountId) return;
                handleProcessReceipt();
            } else {
                sendUserMessage(input);
            }
        }
    };

    const handleTextareaInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
        setInput(e.target.value);
        // Auto-expand textarea up to max-height
        const target = e.target;
        target.style.height = 'auto';
        target.style.height = `${Math.min(target.scrollHeight, 120)}px`;
    };

    // Handle initial prompt from formula bar or external event exactly once
    useEffect(() => {
        if (!isOpen) {
            handledPromptRef.current = null;
            lastVoiceTranscriptRef.current = null;
            return;
        }

        if (initialPrompt && initialPrompt.trim()) {
            const trimmed = initialPrompt.trim();
            if (handledPromptRef.current !== trimmed) {
                handledPromptRef.current = trimmed;
                sendUserMessage(trimmed);
                onPromptConsumed?.();
            }
        }
    }, [initialPrompt, isOpen, sendUserMessage, onPromptConsumed]);

    // Clean up pending receipt preview and selection when drawer is closed
    useEffect(() => {
        if (!isOpen) {
            manualVoiceTriggerRef.current = false;
            revokePendingPreview();
            setPendingReceipt(null);
            setReceiptAccountId('');
        } else if (autoRecordVoice) {
            manualVoiceTriggerRef.current = false;
        }
    }, [isOpen, autoRecordVoice, revokePendingPreview]);

    // Clear one-shot autoSubmitVoice if the user cancels 1-tap recording with Escape
    useEffect(() => {
        if (!isOpen || !autoSubmitVoice) return;
        const handleEscape = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                onAutoSubmitConsumed?.();
            }
        };
        window.addEventListener('keydown', handleEscape);
        return () => window.removeEventListener('keydown', handleEscape);
    }, [isOpen, autoSubmitVoice, onAutoSubmitConsumed]);

    // Mount-only cleanup to revoke pending preview URL on unmount
    useEffect(() => {
        return () => {
            if (pendingPreviewUrlRef.current) {
                URL.revokeObjectURL(pendingPreviewUrlRef.current);
                pendingPreviewUrlRef.current = null;
            }
        };
    }, []);

    if (!isOpen) return null;

    const isInitialChat = messages.length <= 1 && messages[0]?.role === 'model';

    return (
        <div className="ai-drawer-backdrop" onClick={onClose}>
            <div className="ai-drawer-container" onClick={(e) => e.stopPropagation()}>
                {/* Modern Precision Header */}
                <div className="ai-drawer-header">
                    <div className="ai-drawer-title-group">
                        <div className="ai-title-badge">
                            <Sparkles size={16} className="ai-title-sparkle" />
                        </div>
                        <div>
                            <div className="ai-drawer-title">Financial Copilot</div>
                            <div className="ai-drawer-status">
                                <span className="ai-status-dot" />
                                <span>{AI_MODEL_DISPLAY_NAME} • ADK 2.0</span>
                            </div>
                        </div>
                    </div>

                    <div className="ai-drawer-header-actions">
                        <button
                            type="button"
                            className="ai-header-btn"
                            onClick={handleResetChat}
                            title="Start new conversation"
                        >
                            <RotateCcw size={14} />
                            <span>New</span>
                        </button>
                        <button
                            type="button"
                            className="ai-header-btn ai-close-btn"
                            onClick={onClose}
                            title="Close drawer (Esc)"
                        >
                            <X size={16} />
                        </button>
                    </div>
                </div>

                {/* Message Scroll Area */}
                <div className="ai-drawer-messages">
                    {/* Welcome Card & Categorized Quick Starters */}
                    {isInitialChat && (
                        <div className="ai-welcome-card">
                            <div className="ai-welcome-header">
                                <div className="ai-welcome-icon-box">
                                    <Bot size={22} />
                                </div>
                                <div>
                                    <h4 className="ai-welcome-title">Explore Your Financial Ledger</h4>
                                    <p className="ai-welcome-subtitle">
                                        Ask natural language questions about your cash flow, category breakdowns, or balances.
                                    </p>
                                </div>
                            </div>

                            <div className="ai-starters-grid">
                                {QUICK_STARTERS.map((cat) => {
                                    const IconComponent = cat.icon;
                                    return (
                                        <div key={cat.category} className="ai-starter-category">
                                            <div className="ai-starter-category-title">
                                                <IconComponent size={13} />
                                                <span>{cat.category}</span>
                                            </div>
                                            <div className="ai-starter-chips">
                                                {cat.queries.map((q) => (
                                                    <button
                                                        key={q}
                                                        type="button"
                                                        className="ai-starter-chip"
                                                        onClick={() => sendUserMessage(q)}
                                                    >
                                                        <span>{q}</span>
                                                        <ArrowUpRight size={12} className="ai-chip-arrow" />
                                                    </button>
                                                ))}
                                            </div>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}

                    {/* Chat Messages */}
                    {messages.map((msg, index) => (
                        <div key={index} className={`ai-message-row ${msg.role}`}>
                            <div className="ai-message-avatar">
                                {msg.role === 'user' ? (
                                    <User size={14} />
                                ) : (
                                    <Sparkles size={14} />
                                )}
                            </div>

                            <div className="ai-message-content">
                                <div className="ai-message-sender-name">
                                    {msg.role === 'user' ? 'You' : 'Financial Copilot'}
                                </div>

                                <div className="ai-message-bubble">
                                    <CopilotMarkdown content={msg.text} />
                                </div>

                                {msg.retryPrompt && (
                                    <div className="ai-staged-actions">
                                        <button
                                            type="button"
                                            className="ai-starter-chip"
                                            disabled={isLoading}
                                            onClick={() => handleRetryMessage(index, msg.retryPrompt!)}
                                        >
                                            <RotateCcw size={13} />
                                            <span>Retry message</span>
                                        </button>
                                    </div>
                                )}

                                {/* Executed Tool Tags (Transparent Deterministic Grounding) */}
                                {msg.toolsExecuted && msg.toolsExecuted.length > 0 && (
                                    <div className="ai-tools-list">
                                        <span className="ai-tools-label">
                                            <Terminal size={11} />
                                            <span>Tools:</span>
                                        </span>
                                        {msg.toolsExecuted.map(t => (
                                            <span key={t} className="ai-tool-pill">
                                                {t}
                                            </span>
                                        ))}
                                    </div>
                                )}

                                {/* Staged Action HITL Confirmation Card */}
                                {msg.stagedAction && (
                                    <div className={`ai-staged-action-card ${msg.stagedAction.status}`}>
                                        <div className="ai-staged-header">
                                            <ShieldAlert size={15} />
                                            <span>Security Confirmation Required</span>
                                        </div>
                                        <p className="ai-staged-description">{msg.stagedAction.description}</p>
                                        
                                        {msg.stagedAction.status === 'pending' ? (
                                            <div className="ai-staged-actions">
                                                <button
                                                    type="button"
                                                    className="ai-btn-confirm"
                                                    disabled={actionInProgress === msg.stagedAction.id}
                                                    onClick={() => handleConfirmStagedAction(msg.stagedAction!.id)}
                                                >
                                                    <CheckCircle2 size={14} />
                                                    <span>{actionInProgress === msg.stagedAction.id ? 'Executing...' : 'Confirm & Execute'}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    className="ai-btn-cancel"
                                                    disabled={actionInProgress === msg.stagedAction.id}
                                                    onClick={() => handleCancelStagedAction(msg.stagedAction!.id)}
                                                >
                                                    <XCircle size={14} />
                                                    <span>Cancel</span>
                                                </button>
                                            </div>
                                        ) : (
                                            <div className="ai-staged-badge">
                                                {msg.stagedAction.status === 'confirmed' ? (
                                                    <>
                                                        <CheckCircle2 size={13} />
                                                        <span>Confirmed & Executed</span>
                                                    </>
                                                ) : msg.stagedAction.status === 'expired' ? (
                                                    <>
                                                        <Clock size={13} />
                                                        <span>Expired</span>
                                                    </>
                                                ) : (
                                                    <>
                                                        <XCircle size={13} />
                                                        <span>Cancelled</span>
                                                    </>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        </div>
                    ))}

                    {/* Thinking / Streaming Indicator */}
                    {isLoading && (
                        <div className="ai-message-row model ai-thinking-row">
                            <div className="ai-message-avatar ai-thinking-avatar">
                                <Bot size={14} />
                            </div>
                            <div className="ai-message-content">
                                <div className="ai-message-sender-name">Financial Copilot</div>
                                <div className="ai-thinking-card">
                                    <div className="ai-thinking-dots">
                                        <span className="ai-dot" />
                                        <span className="ai-dot" />
                                        <span className="ai-dot" />
                                    </div>
                                    <span className="ai-thinking-text">Analyzing financial ledger with Gemini...</span>
                                </div>
                            </div>
                        </div>
                    )}

                    <div ref={messagesEndRef} />
                </div>

                {/* Modern Precision Input Bar */}
                <form className="ai-drawer-input-form" onSubmit={handleFormSubmit}>
                    {pendingReceipt && (
                        <div className="ai-receipt-preview-banner">
                            <img src={pendingReceipt.previewUrl} alt="Receipt preview" className="ai-receipt-thumb" />
                            <div className="ai-receipt-info">
                                <span className="ai-receipt-name">{pendingReceipt.file.name}</span>
                                <span className="ai-receipt-size">
                                    {(pendingReceipt.file.size / 1024).toFixed(1)} KB • {effectiveReceiptAccountId ? 'Ready to analyze' : 'Select the account you paid with'}
                                </span>
                                <label className="ai-receipt-account-label">
                                    Paid with{' '}
                                    <select
                                        className="ai-receipt-account-select"
                                        aria-label="Account used to pay this receipt"
                                        value={effectiveReceiptAccountId}
                                        onChange={e => setReceiptAccountId(e.target.value)}
                                        disabled={isLoading || isProcessingReceipt}
                                    >
                                        <option value="" disabled>Select account…</option>
                                        {leafAccounts.map(acc => (
                                            <option key={acc.id} value={acc.id}>
                                                {getAccountDisplayName(acc, accounts)}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            </div>
                            <div className="ai-receipt-actions">
                                <button
                                    type="button"
                                    className="ai-receipt-scan-btn"
                                    onClick={() => handleProcessReceipt()}
                                    disabled={isLoading || isProcessingReceipt || !effectiveReceiptAccountId}
                                    title={!effectiveReceiptAccountId ? 'Select the account you paid with first' : 'Scan and stage receipt'}
                                >
                                    <Sparkles size={13} />
                                    <span>Scan & Stage</span>
                                </button>
                                <button
                                    type="button"
                                    className="ai-receipt-remove-btn"
                                    onClick={handleRemovePendingReceipt}
                                    title="Remove receipt"
                                    disabled={isLoading || isProcessingReceipt}
                                >
                                    <X size={14} />
                                </button>
                            </div>
                        </div>
                    )}

                    <div className="ai-input-wrapper">
                        <ReceiptCaptureButton
                            onImageCaptured={handleReceiptCaptured}
                            title="Capture or attach receipt photo"
                            disabled={isLoading || isProcessingReceipt}
                        />
                        <span
                            style={{ display: 'contents' }}
                            onClickCapture={(e) => {
                                if (e.currentTarget.querySelector('button[aria-pressed="false"]')) {
                                    manualVoiceTriggerRef.current = true;
                                    if (autoSubmitVoice) {
                                        onAutoSubmitConsumed?.();
                                    }
                                }
                            }}
                        >
                            <VoiceInputButton
                                onTranscribed={handleVoiceTranscribed}
                                hints={hints}
                                title="Dictate to Copilot (Voice input)"
                                autoStart={autoRecordVoice}
                                onAutoStartConsumed={onAutoRecordConsumed}
                                disabled={isLoading || isProcessingReceipt}
                            />
                        </span>
                        <textarea
                            ref={textareaRef}
                            rows={1}
                            placeholder={pendingReceipt ? "Add note for receipt (or press Enter to parse)..." : "Ask copilot about expenses, accounts, or debts..."}
                            value={input}
                            onChange={handleTextareaInput}
                            onKeyDown={handleTextareaKeyDown}
                            className="ai-drawer-textarea"
                            disabled={isLoading || isProcessingReceipt}
                        />
                        <button
                            type="submit"
                            className="ai-drawer-send-btn"
                            disabled={isLoading || (!input.trim() && !pendingReceipt) || Boolean(pendingReceipt && !effectiveReceiptAccountId)}
                            title={pendingReceipt && !effectiveReceiptAccountId ? 'Select the account you paid with first' : (pendingReceipt ? 'Parse and stage receipt (Enter)' : 'Send message (Enter)')}
                        >
                            <Send size={15} />
                        </button>
                    </div>
                    <div className="ai-input-footer-hint">
                        <span>↵ Enter to send</span>
                        <span className="ai-hint-separator">•</span>
                        <span>Shift + ↵ for newline</span>
                    </div>
                </form>
            </div>
        </div>
    );
}
