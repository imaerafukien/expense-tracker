import React, { useState, useRef, useEffect, useCallback } from 'react';
import { useAuth } from '../context/AuthContext';
import { api, ApiError, type StagedActionDto } from '../services/api';
import CopilotMarkdown from './CopilotMarkdown';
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
import './AiChatDrawer.css';

interface Message {
    role: 'user' | 'model';
    text: string;
    toolsExecuted?: string[];
    stagedAction?: StagedActionDto;
    timestamp?: number;
}

interface AiChatDrawerProps {
    isOpen: boolean;
    onClose: () => void;
    initialPrompt?: string;
    onPromptConsumed?: () => void;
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

export default function AiChatDrawer({ isOpen, onClose, initialPrompt, onPromptConsumed }: AiChatDrawerProps) {
    const { user } = useAuth();
    const storageKey = `expense_copilot_chat_${user?.uid || 'guest'}`;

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

    // Track the last consumed prompt to guarantee single execution per prompt event
    const handledPromptRef = useRef<string | null>(null);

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
                if (m.stagedAction && (resolvedIds.has(m.stagedAction.id) || (data.resolvedActionIds && data.resolvedActionIds.length > 0 && m.stagedAction.status === 'pending'))) {
                    return {
                        ...m,
                        stagedAction: {
                            ...m.stagedAction,
                            status: 'confirmed' as const
                        }
                    };
                }
                return m;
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
            if (error instanceof ApiError) {
                if (error.isTimeout) {
                    errText = 'The AI co-pilot request timed out. Please try again.';
                } else if (error.isUnauthorized) {
                    errText = 'Your session has expired. Please refresh the page and log in again.';
                } else {
                    errText = error.message;
                }
            } else if (error instanceof Error) {
                errText = error.message;
            }
            setMessages([...updatedMessages, { role: 'model', text: `⚠️ ${errText}`, timestamp: Date.now() }]);
        } finally {
            setIsLoading(false);
        }
    }, [user]);

    const handleFormSubmit = (e: React.FormEvent) => {
        e.preventDefault();
        sendUserMessage(input);
    };

    const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendUserMessage(input);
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
                                <span>Gemini 2.5 Flash • ADK 2.0</span>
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
                    <div className="ai-input-wrapper">
                        <textarea
                            ref={textareaRef}
                            rows={1}
                            placeholder="Ask copilot about expenses, accounts, or debts..."
                            value={input}
                            onChange={handleTextareaInput}
                            onKeyDown={handleTextareaKeyDown}
                            className="ai-drawer-textarea"
                        />
                        <button
                            type="submit"
                            className="ai-drawer-send-btn"
                            disabled={isLoading || !input.trim()}
                            title="Send message (Enter)"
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
