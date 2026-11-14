/**
 * @purpose Firebase Authentication middleware for validating Bearer ID tokens and asserting staging access allowlists.
 *
 * @primitive Authentication Middleware
 *
 * @invariant Every protected endpoint request must contain a valid Firebase ID token in the Bearer Authorization header.
 *
 * @sideEffects Verifies cryptographic token signatures against Firebase Auth; attaches userId and userEmail to Request.
 */

import { Request, Response, NextFunction } from 'express';
import { adminAuth } from '../firebase.js';

/**
 * @purpose Express Request interface augmented with authenticated Firebase user ID and email.
 */
export interface AuthenticatedRequest extends Request {
    userId?: string;
    userEmail?: string;
}

/**
 * @purpose Authentication middleware validating Firebase ID tokens and attaching verified user identity to the request.
 */
export async function authenticateToken(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): Promise<void> {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json({
            jsonrpc: '2.0',
            error: {
                code: -32001,
                message: 'Unauthorized: Missing or invalid Authorization header (expected Bearer token).'
            }
        });
        return;
    }

    const token = authHeader.split('Bearer ')[1].trim();

    try {
        const decodedToken = await adminAuth.verifyIdToken(token);
        req.userId = decodedToken.uid;
        req.userEmail = decodedToken.email;

        // In staging environment, restrict backend access to authorized developer email(s)
        if (process.env.APP_ENV === 'staging' && process.env.STAGING_ALLOWED_EMAIL) {
            const allowed = process.env.STAGING_ALLOWED_EMAIL.split(',').map(e => e.trim().toLowerCase());
            const userEmail = (decodedToken.email || '').toLowerCase();
            if (!userEmail || !allowed.includes(userEmail)) {
                console.warn(`[Staging Security] Blocked unauthorized email "${userEmail}" on staging MCP backend.`);
                res.status(403).json({
                    jsonrpc: '2.0',
                    error: {
                        code: -32003,
                        message: `Access denied. Staging environment is restricted to authorized tester(s).`
                    }
                });
                return;
            }
        }

        next();
    } catch (error) {
        console.error('Firebase Auth verification failed:', error);
        res.status(403).json({
            jsonrpc: '2.0',
            error: {
                code: -32002,
                message: 'Forbidden: Invalid or expired Firebase ID token.'
            }
        });
    }
}
