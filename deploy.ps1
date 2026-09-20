# =============================================================================
# Automated Production Deployment Script: Expense Tracker + Cloud Run MCP
# Target Project: meowie-accounts-b85ee
# =============================================================================

$ErrorActionPreference = "Stop"
$ProjectID = "meowie-accounts-b85ee"
$Region = "us-central1"
$ServiceName = "expense-tracker-mcp"

Write-Host "`n🚀 [1/5] Checking Google Cloud CLI Authentication..." -ForegroundColor Cyan
$gcloudAccount = (gcloud config get-value account 2>$null)
if (-not $gcloudAccount -or $gcloudAccount -eq "(unset)") {
    Write-Host "👉 Please log into Google Cloud CLI in the browser that opens..." -ForegroundColor Yellow
    gcloud auth login
    gcloud config set project $ProjectID
} else {
    Write-Host "   Authenticated as: $gcloudAccount" -ForegroundColor Green
    gcloud config set project $ProjectID 2>$null
}

Write-Host "`n🔥 [2/5] Checking Firebase CLI Authentication..." -ForegroundColor Cyan
$firebaseAccount = (npx -y firebase-tools@latest login:list 2>$null | Select-String "@")
if (-not $firebaseAccount) {
    Write-Host "👉 Please log into Firebase CLI in the browser that opens..." -ForegroundColor Yellow
    npx -y firebase-tools@latest login
} else {
    Write-Host "   Firebase CLI authenticated." -ForegroundColor Green
}

Write-Host "`n☁️  [3/5] Deploying MCP Backend to Google Cloud Run..." -ForegroundColor Cyan
Push-Location mcp-server
try {
    gcloud run deploy $ServiceName `
        --source . `
        --project $ProjectID `
        --region $Region `
        --platform managed `
        --allow-unauthenticated `
        --max-instances 2 `
        --min-instances 0 `
        --concurrency 80 `
        --cpu 1 `
        --memory 512Mi `
        --set-env-vars GOOGLE_CLOUD_PROJECT=$ProjectID,NODE_ENV=production,USE_FIREBASE_EMULATORS=false
} finally {
    Pop-Location
}

# Retrieve the public Cloud Run Service URL
$CloudRunUrl = (gcloud run services describe $ServiceName --project $ProjectID --region $Region --format="value(status.url)" 2>$null).Trim()
if (-not $CloudRunUrl) {
    Write-Error "Could not determine Cloud Run Service URL. Deployment may have failed."
    exit 1
}

Write-Host "`n🔗 Cloud Run Backend deployed successfully:" -ForegroundColor Green
Write-Host "   $CloudRunUrl" -ForegroundColor White

Write-Host "`n📦 [4/5] Building Frontend with Live Backend Target..." -ForegroundColor Cyan
Set-Content -Path ".env.production" -Value "VITE_FIREBASE_API_KEY=AIzaSyDPPJ-2S0gUzslGpRxvjw7BkF0uey7yfj4`nVITE_FIREBASE_AUTH_DOMAIN=meowie-accounts-b85ee.firebaseapp.com`nVITE_FIREBASE_PROJECT_ID=meowie-accounts-b85ee`nVITE_FIREBASE_STORAGE_BUCKET=meowie-accounts-b85ee.firebasestorage.app`nVITE_FIREBASE_MESSAGING_SENDER_ID=763402240771`nVITE_FIREBASE_APP_ID=1:763402240771:web:240b287f1765478f8ddf36`nVITE_USE_FIREBASE_EMULATOR=false`nVITE_MCP_SERVER_URL=$CloudRunUrl`n"
Set-Content -Path ".env.local" -Value "VITE_FIREBASE_API_KEY=AIzaSyDPPJ-2S0gUzslGpRxvjw7BkF0uey7yfj4`nVITE_FIREBASE_AUTH_DOMAIN=meowie-accounts-b85ee.firebaseapp.com`nVITE_FIREBASE_PROJECT_ID=meowie-accounts-b85ee`nVITE_FIREBASE_STORAGE_BUCKET=meowie-accounts-b85ee.firebasestorage.app`nVITE_FIREBASE_MESSAGING_SENDER_ID=763402240771`nVITE_FIREBASE_APP_ID=1:763402240771:web:240b287f1765478f8ddf36`nVITE_USE_FIREBASE_EMULATOR=false`nVITE_MCP_SERVER_URL=$CloudRunUrl`n"

npm run build

Write-Host "`n🌐 [5/5] Deploying to Firebase Hosting..." -ForegroundColor Cyan
npx -y firebase-tools@latest deploy --only hosting --project $ProjectID

Write-Host "`n🎉 ===========================================================" -ForegroundColor Green
Write-Host "   DEPLOYMENT COMPLETE!" -ForegroundColor Green
Write-Host "   Live App:    https://$ProjectID.web.app" -ForegroundColor Cyan
Write-Host "   MCP Backend: $CloudRunUrl" -ForegroundColor Cyan
Write-Host "===========================================================`n" -ForegroundColor Green
