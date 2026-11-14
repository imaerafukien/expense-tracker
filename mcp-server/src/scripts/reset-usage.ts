/**
 * @purpose Administrative maintenance script to reset weekly user usage counters and system AI governance tokens in Firestore.
 *
 * @primitive Usage Reset Script
 *
 * @sideEffects Updates Firestore documents under users/{userId}/usage_summary/current and system/ai_governance.
 */

import { adminDb } from '../firebase.js';

async function resetUsage() {
    const users = await adminDb.collection('users').get();
    for (const u of users.docs) {
        const summaryRef = adminDb.collection('users').doc(u.id).collection('usage_summary').doc('current');
        await summaryRef.set({
            totalTokensThisWeek: 0,
            agentCallsThisWeek: 0,
            receiptScansThisWeek: 0
        }, { merge: true });
        console.log(`Reset usage for user: ${u.id}`);
    }
    const govRef = adminDb.collection('system').doc('ai_governance');
    await govRef.set({
        totalTokensToday: 0
    }, { merge: true });
    console.log('Reset ai_governance circuit breaker');
}

resetUsage()
    .then(() => {
        console.log('Usage reset successfully');
        process.exit(0);
    })
    .catch((err) => {
        console.error('Failed to reset usage:', err);
        process.exit(1);
    });
