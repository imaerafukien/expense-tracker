import React, { useState, useRef, useEffect } from 'react';
import { useAuth } from '../context/AuthContext';
import { api, ApiError, type StagedActionDto } from '../services/api';
import { Sparkles, X, Send, Bot, Database, RotateCcw, ShieldAlert, CheckCircle2, XCircle } from 'lucide-react';
import './AiChatDrawer.css';

interface Message {
    role: 'user' | 'model';
    text: string;
    toolsExecuted?: string[];
    stagedAction?: StagedActionDto;
}

interface AiChatDrawerProps {
    isOpen: boolean;
    onClose: () => void;
}

const INITIAL_MESSAGE: Message = {
    role: 'model',
    text: 'Hello! I am your Expense Tracker AI Co-Pilot powered by Gemini 2.5 Flash & ADK 2.0. You can ask me about your accounts, spending categories, or recent transactions.'
};

export default function AiChatDrawer({ isOpen, onClose }: AiChatDrawerProps) {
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
            messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
        }
    }, [messages, isLoading, isOpen]);

    if (!isOpen) return null;

    const handleResetChat = () => {
        setMessages([INITIAL_MESSAGE]);
        try {
            sessionStorage.removeItem(storageKey);
        } catch {
            // ignore
        }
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
                    text: `✅ Confirmed and executed: ${description}`
                }
            ]);
        } catch (error: unknown) {
            console.error('Error confirming staged action:', error);
            const errText = error instanceof Error ? error.message : 'Failed to confirm action.';
            setMessages(prev => [
                ...prev,
                {
                    role: 'model',
                    text: `⚠️ Error confirming action: ${errText}`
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
                    text: `⚠️ Error cancelling action: ${errText}`
                }
            ]);
        } finally {
            setActionInProgress(null);
        }
    };

    const handleSend = async (e: React.FormEvent) => {
        e.preventDefault();
        const userText = input.trim();
        if (!userText || isLoading) return;

        const updatedMessages: Message[] = [...messages, { role: 'user', text: userText }];
        setMessages(updatedMessages);
        setInput('');
        setIsLoading(true);

        try {
            // Prepare history payload: filter out warning/error notices and take sliding window of last 20 messages
            const historyPayload = messages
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
                stagedAction: data.stagedAction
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
            setMessages([...updatedMessages, { role: 'model', text: `⚠️ ${errText}` }]);
        } finally {
            setIsLoading(false);
        }
    };


    return (
        <div className="ai-drawer-backdrop" onClick={onClose}>
            <div className="ai-drawer-container" onClick={(e) => e.stopPropagation()}>
                <div className="ai-drawer-header">
                    <h3>
                        <Sparkles size={18} color="var(--accent-primary)" />
                        AI Financial Co-Pilot
                    </h3>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <button 
                            className="receipt-modal-close" 
                            onClick={handleResetChat}
                            title="Start new conversation"
                            style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '0.8rem', padding: '4px 8px' }}
                        >
                            <RotateCcw size={14} />
                            <span>New</span>
                        </button>
                        <button className="receipt-modal-close" onClick={onClose} title="Close drawer">
                            <X size={18} />
                        </button>
                    </div>
                </div>

                <div className="ai-drawer-messages">
                    {messages.map((msg, index) => (
                        <div key={index} className={`ai-message ${msg.role}`}>
                            <div className="ai-message-bubble">
                                {msg.text}
                            </div>
                            {msg.stagedAction && (
                                <div className={`ai-staged-action-card ${msg.stagedAction.status}`}>
                                    <div className="ai-staged-header">
                                        <ShieldAlert size={16} />
                                        <span>Confirmation Required</span>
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
                                                <span>Confirm</span>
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
                                            {msg.stagedAction.status === 'confirmed'
                                                ? '✓ Confirmed & Executed'
                                                : msg.stagedAction.status === 'expired'
                                                    ? '⌛ Expired'
                                                    : '✗ Cancelled'}
                                        </div>
                                    )}
                                </div>
                            )}
                            {msg.toolsExecuted && msg.toolsExecuted.length > 0 && (
                                <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                                    {msg.toolsExecuted.map(t => (
                                        <span key={t} className="ai-tool-pill">
                                            <Database size={10} />
                                            MCP: {t}
                                        </span>
                                    ))}
                                </div>
                            )}
                        </div>
                    ))}
                    {isLoading && (
                        <div className="ai-message model">
                            <div className="ai-message-bubble" style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                                <Bot size={16} className="receipt-spinner" />
                                <span>Gemini 2.5 Flash is thinking...</span>
                            </div>
                        </div>
                    )}
                    <div ref={messagesEndRef} />
                </div>

                <form className="ai-drawer-input-form" onSubmit={handleSend}>
                    <input
                        type="text"
                        placeholder="Ask co-pilot about spending or accounts..."
                        value={input}
                        onChange={(e) => setInput(e.target.value)}
                    />
                    <button type="submit" disabled={isLoading || !input.trim()}>
                        <Send size={16} />
                    </button>
                </form>
            </div>
        </div>
    );
}
