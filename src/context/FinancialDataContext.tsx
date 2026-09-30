import React, { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import { useAuth } from './AuthContext';
import {
    subscribeToAccounts,
    subscribeToCategories,
    subscribeToContacts,
    subscribeToTransactions,
    getAccounts,
    getCategories,
    getContacts,
    type Account,
    type Category,
    type Contact,
    type Transaction
} from '../firebase/db';

export interface FinancialDataContextType {
    accounts: Account[];
    categories: Category[];
    contacts: Contact[];
    transactions: Transaction[];
    loading: boolean;
    loadingTransactions: boolean;
    getAccountById: (id: string | undefined | null) => Account | undefined;
    getCategoryById: (id: string | undefined | null) => Category | undefined;
    getContactById: (id: string | undefined | null) => Contact | undefined;
    refreshAccounts: () => Promise<void>;
    refreshCategories: () => Promise<void>;
    refreshContacts: () => Promise<void>;
}

const FinancialDataContext = createContext<FinancialDataContextType | undefined>(undefined);

/**
 * Shared Reference Data Provider & Cache
 * 
 * Why this is an SWE Best Practice:
 * 1. Single Source of Truth: Accounts, categories, and contacts are maintained once in memory
 * 2. Zero-Latency Opens: Modals like AddTransactionModal and ReceiptScannerModal open instantaneously
 *    with already-loaded data, avoiding visual layout pop-in and spinner flashes
 * 3. Cost & Network Reduction: Eliminates redundant Firestore reads across every page navigation
 * 4. Real-time Reactivity: Powered by Firestore `onSnapshot` listeners, so account balance changes
 *    or newly created categories propagate immediately to every open component
 */
export const FinancialDataProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const { user } = useAuth();
    const [accounts, setAccounts] = useState<Account[]>([]);
    const [categories, setCategories] = useState<Category[]>([]);
    const [contacts, setContacts] = useState<Contact[]>([]);
    const [transactions, setTransactions] = useState<Transaction[]>([]);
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

        return () => {
            clearTimeout(safetyTimeout);
            unsubAccounts();
            unsubCategories();
            unsubContacts();
            unsubTransactions();
        };
    }, [user]);

    // O(1) Fast ID lookup maps
    const accountMap = useMemo(() => new Map(accounts.map(a => [a.id, a])), [accounts]);
    const categoryMap = useMemo(() => new Map(categories.map(c => [c.id, c])), [categories]);
    const contactMap = useMemo(() => new Map(contacts.map(c => [c.id, c])), [contacts]);

    const getAccountById = useCallback((id: string | undefined | null) => {
        if (!id) return undefined;
        return accountMap.get(id);
    }, [accountMap]);

    const getCategoryById = useCallback((id: string | undefined | null) => {
        if (!id) return undefined;
        return categoryMap.get(id);
    }, [categoryMap]);

    const getContactById = useCallback((id: string | undefined | null) => {
        if (!id) return undefined;
        return contactMap.get(id);
    }, [contactMap]);

    const refreshAccounts = useCallback(async () => {
        if (!user) return;
        const accs = await getAccounts(user.uid);
        setAccounts(accs);
    }, [user]);

    const refreshCategories = useCallback(async () => {
        if (!user) return;
        const cats = await getCategories(user.uid);
        setCategories(cats);
    }, [user]);

    const refreshContacts = useCallback(async () => {
        if (!user) return;
        const cnts = await getContacts(user.uid);
        setContacts(cnts);
    }, [user]);

    const value = useMemo(() => ({
        accounts,
        categories,
        contacts,
        transactions,
        loading,
        loadingTransactions,
        getAccountById,
        getCategoryById,
        getContactById,
        refreshAccounts,
        refreshCategories,
        refreshContacts
    }), [
        accounts,
        categories,
        contacts,
        transactions,
        loading,
        loadingTransactions,
        getAccountById,
        getCategoryById,
        getContactById,
        refreshAccounts,
        refreshCategories,
        refreshContacts
    ]);

    return (
        <FinancialDataContext.Provider value={value}>
            {children}
        </FinancialDataContext.Provider>
    );
};

// eslint-disable-next-line react-refresh/only-export-components
export const useFinancialData = (): FinancialDataContextType => {
    const context = useContext(FinancialDataContext);
    if (!context) {
        throw new Error('useFinancialData must be used within a FinancialDataProvider');
    }
    return context;
};
