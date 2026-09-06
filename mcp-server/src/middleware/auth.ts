import { Request, Response, NextFunction } from 'express';
import { adminAuth } from '../firebase.js';

export interface AuthenticatedRequest extends Request {
    userId?: string;
    userEmail?: string;
}

/**
 * Authentication Middleware
 * Validates the Firebase Auth ID Token sent in the Authorization header.
 * Attaches verified userId to the Express Request object.
 */
export async function authenticateToken(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction
): Promise<void> {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        // In local development/testing without token, check for dev header or reject
        if (process.env.NODE_ENV !== 'production' && req.headers['x-dev-user-id']) {
            req.userId = req.headers['x-dev-user-id'] as string;
            return next();
        }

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
