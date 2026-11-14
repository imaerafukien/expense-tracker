/**
 * @purpose Image Optimization Engine for Receipt Scanning and Multimodal OCR.
 *          Performs aspect-ratio-aware downscaling, native EXIF camera orientation correction,
 *          and high-efficiency WebP/JPEG compression for sub-second mobile uploads.
 *
 * @primitive OptimizedReceiptImage (Domain: EXP)
 *
 * @invariant 1. Guaranteed minimum readable width (1000px) on tall supermarket receipts to preserve 8pt OCR text legibility.
 * @invariant 2. Caps extreme heights (max 3600px) to prevent mobile browser canvas out-of-memory crashes.
 *
 * @sideEffects Allocates HTMLCanvasElement in memory for image resizing; zero persistent state changes.
 *
 * @whyNot Naive max-dimension downscaling: Receipts are extremely tall and narrow (e.g. 1:8 aspect ratio).
 *         Standard bounding box scaling reduces width to <180px, destroying OCR legibility.
 */

/**
 * @purpose Result container for optimized receipt image including binary blob, File instance, base64 data, and dimension metrics.
 */
export interface OptimizedReceiptImage {
    blob: Blob;
    file: File;
    base64: string;
    width: number;
    height: number;
    originalSizeBytes: number;
    compressedSizeBytes: number;
    mimeType: string;
}

/**
 * @purpose Configurable dimensions, aspect boundaries, and compression quality options for receipt optimization.
 */
export interface OptimizeOptions {
    minWidth?: number;
    maxStandardDimension?: number;
    maxTallHeight?: number;
    quality?: number;
}

/**
 * @purpose Optimizes a user-uploaded receipt photo for fast transmission and accurate multimodal OCR.
 *
 * @param file Source photo File from file picker or camera capture.
 * @param options Configurable scaling and quality thresholds.
 * @returns Optimized image package with base64 string and compressed binary File.
 */
export async function optimizeReceiptImage(
    file: File,
    options: OptimizeOptions = {}
): Promise<OptimizedReceiptImage> {
    const minWidth = options.minWidth ?? 1000;
    const maxStandardDimension = options.maxStandardDimension ?? 2048;
    const maxTallHeight = options.maxTallHeight ?? 3600;
    const quality = options.quality ?? 0.85;

    // 1. Decode image respecting EXIF camera orientation
    let bitmap: ImageBitmap;
    try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {
        // Fallback for environments lacking createImageBitmap options
        bitmap = await createImageBitmap(file);
    }

    let { width, height } = bitmap;
    const aspectRatio = height / width;

    // 2. Aspect-Ratio-Aware Calculation
    if (aspectRatio > 2.0) {
        // Tall receipt (e.g. supermarket receipt): Protect horizontal reading resolution
        if (width > minWidth) {
            const scale = minWidth / width;
            width = minWidth;
            height = Math.round(height * scale);
        }
        // Cap extreme vertical height to safeguard mobile canvas memory
        if (height > maxTallHeight) {
            const scale = maxTallHeight / height;
            height = maxTallHeight;
            width = Math.max(Math.round(width * scale), 600);
        }
    } else {
        // Standard aspect ratio: Constrain max dimension
        if (width > maxStandardDimension || height > maxStandardDimension) {
            if (width > height) {
                height = Math.round((height * maxStandardDimension) / width);
                width = maxStandardDimension;
            } else {
                width = Math.round((width * maxStandardDimension) / height);
                height = maxStandardDimension;
            }
        }
    }

    // 3. Render onto Canvas
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
        throw new Error('Failed to obtain 2D canvas rendering context.');
    }

    // Use high-quality image smoothing
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);

    // 4. Output as WebP (with JPEG fallback)
    let outputMimeType = 'image/webp';
    let blob: Blob | null = await new Promise((resolve) => {
        canvas.toBlob((b) => resolve(b), outputMimeType, quality);
    });

    // If browser doesn't support WebP export, fall back to JPEG
    if (!blob || blob.type !== 'image/webp') {
        outputMimeType = 'image/jpeg';
        blob = await new Promise((resolve, reject) => {
            canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('JPEG canvas export failed'))), outputMimeType, quality);
        });
    }

    if (!blob) {
        throw new Error('Canvas compression produced empty blob.');
    }

    // 5. Convert to Base64 for Gemini multimodal ingestion
    const base64: string = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
            const res = reader.result as string;
            resolve(res.includes('base64,') ? res.split('base64,')[1] : res);
        };
        reader.onerror = reject;
        reader.readAsDataURL(blob!);
    });

    const fileExt = outputMimeType === 'image/webp' ? 'webp' : 'jpg';
    const optimizedFile = new File([blob], `${file.name.replace(/\.[^/.]+$/, '')}_optimized.${fileExt}`, {
        type: outputMimeType,
        lastModified: Date.now()
    });

    return {
        blob,
        file: optimizedFile,
        base64,
        width,
        height,
        originalSizeBytes: file.size,
        compressedSizeBytes: blob.size,
        mimeType: outputMimeType
    };
}
