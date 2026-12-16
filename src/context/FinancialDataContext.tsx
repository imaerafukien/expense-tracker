/**
 * @purpose Centralized Financial Reference Data Provider and Real-Time Memory Cache.
 *          Maintains synchronized in-memory state for accounts, categories, contacts, and transactions,
 *          eliminating redundant Firestore reads and visual layout pop-in flashes across views.
 *
 * @primitive FinancialDataCache (Domain: EXP)
 *
 * @invariant Real-time updates via onSnapshot propagate immediately across open modals and views.
 *
 * @sideEffects Establishes multiple Firestore onSnapshot real-time listeners for the authenticated user.
 *
 * @whyNot Decentralized per-page queries: Redundant Firestore reads increase billable usage and create
 *         disjoint state between ledger views, entry forms, and summary charts.
 */

import React, { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import { useAuth } from './AuthContext';
import {
    subscribeToAccounts,
    subscribeToCategories,
    subscribeToContacts,
    subscribeToTransactions,
    subscribeToDebtRecords,
    subscribeToInvestments,
    subscribeToSubscriptionPools,
    getAccounts,
    getCategories,
    getContacts,
    getDebtRecords,
    getInvestments,
    getSubscriptionPools,
    type Account,
    type Category,
    type Contact,
    type Transaction,
    type DebtRecord,
    type InvestmentHolding,
    type SubscriptionPool
} from '../firebase/db';

/**
 * @purpose Financial data context contract providing entities, loading flags, ID lookups, and refresh triggers.
 */
export interface FinancialDataContextType {
    accounts: Account[];
    categories: Category[];
    contacts: Contact[];
    transactions: Transaction[];
    debtRecords: DebtRecord[];
    investments: InvestmentHolding[];
    subscriptionPools: SubscriptionPool[];
    loading: boolean;
    loadingTransactions: boolean;
    getAccountById: (id: string | undefined | null) => Account | undefined;
    getCategoryById: (id: string | undefined | null) => Category | undefined;
    getContactById: (id: string | undefined | null) => Contact | undefined;
    getDebtRecordById: (id: string | undefined | null) => DebtRecord | undefined;
    getInvestmentById: (id: string | undefined | null) => InvestmentHolding | undefined;
    getSubscriptionPoolById: (id: string | undefined | null) => SubscriptionPool | undefined;
    refreshAccounts: () => Promise<void>;
    refreshCategories: () => Promise<void>;
    refreshContacts: () => Promise<void>;
    refreshDebtRecords: () => Promise<void>;
    refreshInvestments: () => Promise<void>;
    refreshSubscriptionPools: () => Promise<void>;
}

const FinancialDataContext = createContext<FinancialDataContextType | undefined>(undefined);

/**
 * @purpose Shared reference data provider caching accounts, categories, contacts, transactions, and debt records in memory with real-time listeners.
 */
export const FinancialDataProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const { user } = useAuth();
    const [accounts, setAccounts] = useState<Account[]>([]);
    const [categories, setCategories] = useState<Category[]>([]);
    const [contacts, setContacts] = useState<Contact[]>([]);
    const [transactions, setTransactions] = useState<Transaction[]>([]);
    const [debtRecords, setDebtRecords] = useState<DebtRecord[]>([]);
    const [investments, setInvestments] = useState<InvestmentHolding[]>([]);
    const [subscriptionPools, setSubscriptionPools] = useState<SubscriptionPool[]>([]);
    const [loading, setLoading] = useState<boolean>(true);
    const [loadingTransactions, setLoadingTransactions] = useState<boolean>(true);
    const [prevUserId, setPrevUserId] = useState<string | null>(user?.uid ?? null);

    if (user?.uid !== prevUserId) {
        setPrevUserId(user?.uid ?? null);
        if (!user) {
            setAccounts([]);
            setCategories([]);
            setContacts([]);
            setTransactions([]);
            setDebtRecords([]);
            setInvestments([]);
            setSubscriptionPools([]);
            setLoading(false);
            setLoadingTransactions(false);
        } else {
            setLoading(true);
            setLoadingTransactions(true);
        }
    }

    useEffect(() => {
        if (!user) return;

        let accountsLoaded = false;
        let categoriesLoaded = false;
        let contactsLoaded = false;

        const checkLoaded = () => {
            if (accountsLoaded && categoriesLoaded && contactsLoaded) {
                setLoading(false);
            }
        };

        // Safety timeout fallback: if offline or any subscription stalls, unblock the UI
        const safetyTimeout = setTimeout(() => {
            setLoading(false);
            setLoadingTransactions(false);
        }, 8000);

        const unsubAccounts = subscribeToAccounts(
            user.uid,
            (accs) => {
                setAccounts(accs);
                accountsLoaded = true;
                checkLoaded();
            },
            (err) => {
                console.warn('FinancialDataContext: Accounts subscription error', err);
                accountsLoaded = true;
                checkLoaded();
            }
        );

        const unsubCategories = subscribeToCategories(
            user.uid,
            (cats) => {
                setCategories(cats);
                categoriesLoaded = true;
                checkLoaded();
            },
            (err) => {
                console.warn('FinancialDataContext: Categories subscription error', err);
                categoriesLoaded = true;
                checkLoaded();
            }
        );

        const unsubContacts = subscribeToContacts(
            user.uid,
            (cnts) => {
                setContacts(cnts);
                contactsLoaded = true;
                checkLoaded();
            },
            (err) => {
                console.warn('FinancialDataContext: Contacts subscription error', err);
                contactsLoaded = true;
                checkLoaded();
            }
        );

        const unsubTransactions = subscribeToTransactions(
            user.uid,
            (txs) => {
                setTransactions(txs);
                setLoadingTransactions(false);
            },
            (err) => {
                console.warn('FinancialDataContext: Transactions subscription error', err);
                setLoadingTransactions(false);
            }
        );

        const unsubDebtRecords = subscribeToDebtRecords(
            user.uid,
            (debts) => {
                setDebtRecords(debts);
            },
            (err) => {
                console.warn('FinancialDataContext: DebtRecords subscription error', err);
            }
        );

        const unsubInvestments = subscribeToInvestments(
            user.uid,
            (invs) => {
                setInvestments(invs);
            },
            (err) => {
                console.warn('FinancialDataContext: Investments subscription error', err);
            }
        );

        const unsubSubscriptionPools = subscribeToSubscriptionPools(
            user.uid,
            (pools) => {
                setSubscriptionPools(pools);
            },
            (err) => {
                console.warn('FinancialDataContext: Subscription pools subscription error', err);
            }
        );

        return () => {
            clearTimeout(safetyTimeout);
            unsubAccounts();
            unsubCategories();
            unsubContacts();
            unsubTransactions();
            unsubDebtRecords();
            unsubInvestments();
            unsubSubscriptionPools();
        };
    }, [user]);

    const getAccountById = useCallback((id: string | undefined | null): Account | undefined => {
        if (!id) return undefined;
        return accounts.find(a => a.id === id);
    }, [accounts]);

    const getCategoryById = useCallback((id: string | undefined | null): Category | undefined => {
        if (!id) return undefined;
        return categories.find(c => c.id === id);
    }, [categories]);

    const getContactById = useCallback((id: string | undefined | null): Contact | undefined => {
        if (!id) return undefined;
        return contacts.find(c => c.id === id);
    }, [contacts]);

    const getDebtRecordById = useCallback((id: string | undefined | null): DebtRecord | undefined => {
        if (!id) return undefined;
        return debtRecords.find(d => d.id === id);
    }, [debtRecords]);

    const getInvestmentById = useCallback((id: string | undefined | null): InvestmentHolding | undefined => {
        if (!id) return undefined;
        return investments.find(h => h.id === id);
    }, [investments]);

    const getSubscriptionPoolById = useCallback((id: string | undefined | null): SubscriptionPool | undefined => {
        if (!id) return undefined;
        return subscriptionPools.find(p => p.id === id);
    }, [subscriptionPools]);

    const refreshAccounts = useCallback(async () => {
        if (!user) return;
        try {
            const accs = await getAccounts(user.uid);
            setAccounts(accs);
        } catch (err) {
            console.error('Manual refreshAccounts failed', err);
        }
    }, [user]);

    const refreshCategories = useCallback(async () => {
        if (!user) return;
        try {
            const cats = await getCategories(user.uid);
            setCategories(cats);
        } catch (err) {
            console.error('Manual refreshCategories failed', err);
        }
    }, [user]);

    const refreshContacts = useCallback(async () => {
        if (!user) return;
        try {
            const cnts = await getContacts(user.uid);
            setContacts(cnts);
        } catch (err) {
            console.error('Manual refreshContacts failed', err);
        }
    }, [user]);

    const refreshDebtRecords = useCallback(async () => {
        if (!user) return;
        try {
            const debts = await getDebtRecords(user.uid);
            setDebtRecords(debts);
        } catch (err) {
            console.error('Manual refreshDebtRecords failed', err);
        }
    }, [user]);

    const refreshInvestments = useCallback(async () => {
        if (!user) return;
        try {
            const invs = await getInvestments(user.uid);
            setInvestments(invs);
        } catch (err) {
            console.error('Manual refreshInvestments failed', err);
        }
    }, [user]);

    const refreshSubscriptionPools = useCallback(async () => {
        if (!user) return;
        try {
            const pools = await getSubscriptionPools(user.uid);
            setSubscriptionPools(pools);
        } catch (err) {
            console.error('Manual refreshSubscriptionPools failed', err);
        }
    }, [user]);

    const value = useMemo<FinancialDataContextType>(() => ({
        accounts,
        categories,
        contacts,
        transactions,
        debtRecords,
        investments,
        subscriptionPools,
        loading,
        loadingTransactions,
        getAccountById,
        getCategoryById,
        getContactById,
        getDebtRecordById,
        getInvestmentById,
        getSubscriptionPoolById,
        refreshAccounts,
        refreshCategories,
        refreshContacts,
        refreshDebtRecords,
        refreshInvestments,
        refreshSubscriptionPools
    }), [
        accounts,
        categories,
        contacts,
        transactions,
        debtRecords,
        investments,
        subscriptionPools,
        loading,
        loadingTransactions,
        getAccountById,
        getCategoryById,
        getContactById,
        getDebtRecordById,
        getInvestmentById,
        getSubscriptionPoolById,
        refreshAccounts,
        refreshCategories,
        refreshContacts,
        refreshDebtRecords,
        refreshInvestments,
        refreshSubscriptionPools
    ]);

    return (
        <FinancialDataContext.Provider value={value}>
            {children}
        </FinancialDataContext.Provider>
    );
};

/**
 * @purpose Hook to consume central financial data cache, entity lookups, and manual refresh triggers.
 */
// eslint-disable-next-line react-refresh/only-export-components
export const useFinancialData = (): FinancialDataContextType => {
    const context = useContext(FinancialDataContext);
    if (!context) {
        throw new Error('useFinancialData must be used within a FinancialDataProvider');
    }
    return context;
};
