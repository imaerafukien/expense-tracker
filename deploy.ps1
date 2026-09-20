# =============================================================================
# Automated Production Deployment Script: Expense Tracker + Cloud Run MCP
# Target Project: meowie-accounts-b85ee
# =============================================================================

$ProjectID = "meowie-accounts-b85ee"
$Region = "us-central1"
$ServiceName = "expense-tracker-mcp"

Write-Host "`n[1/4] Ensuring Google Cloud & Firebase Authentication..." -ForegroundColor Cyan

# Check gcloud active account
$activeAccount = (gcloud auth list --filter=status:ACTIVE --format="value(account)" 2>$null).Trim()
if (-not $activeAccount) {
    Write-Host "Please log into Google Cloud CLI in the browser..." -ForegroundColor Yellow
    gcloud auth login --update-adc
} else {
    Write-Host " Authenticated in gcloud as $activeAccount" -ForegroundColor Green
}
gcloud config set project $ProjectID

# Check firebase login status
$fbAccount = (npx -y firebase-tools@latest login:list 2>$null | Select-String "Logged in as")
if (-not $fbAccount) {
    Write-Host "Please log into Firebase CLI in the browser..." -ForegroundColor Yellow
    npx -y firebase-tools@latest login
} else {
    Write-Host " $fbAccount" -ForegroundColor Green
}

Write-Host "`n[2/4] Deploying MCP Backend to Google Cloud Run..." -ForegroundColor Cyan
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
        --set-env-vars "GOOGLE_CLOUD_PROJECT=$ProjectID,NODE_ENV=production,USE_FIREBASE_EMULATORS=false" `
        --quiet
} finally {
    Pop-Location
}

# Retrieve the public Cloud Run Service URL
$CloudRunUrl = (gcloud run services describe $ServiceName --project $ProjectID --region $Region --format="value(status.url)").Trim()
if (-not $CloudRunUrl) {
    Write-Error "Could not determine Cloud Run Service URL. Deployment may have failed."
    exit 1
}

Write-Host "`nCloud Run Backend deployed successfully:" -ForegroundColor Green
Write-Host "   $CloudRunUrl" -ForegroundColor White

Write-Host "`n[3/4] Building Frontend with Live Backend Target..." -ForegroundColor Cyan
$envContent = @"
VITE_FIREBASE_API_KEY=AIzaSyDPPJ-2S0gUzslGpRxvjw7BkF0uey7yfj4
VITE_FIREBASE_AUTH_DOMAIN=meowie-accounts-b85ee.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=meowie-accounts-b85ee
VITE_FIREBASE_STORAGE_BUCKET=meowie-accounts-b85ee.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=763402240771
VITE_FIREBASE_APP_ID=1:763402240771:web:240b287f1765478f8ddf36
VITE_USE_FIREBASE_EMULATOR=false
VITE_MCP_SERVER_URL=$CloudRunUrl
"@

Set-Content -Path ".env.production" -Value $envContent -Encoding Ascii
Set-Content -Path ".env.local" -Value $envContent -Encoding Ascii

npm run build

Write-Host "`n[4/4] Deploying to Firebase Hosting..." -ForegroundColor Cyan
npx -y firebase-tools@latest deploy --only hosting --project $ProjectID

Write-Host "`n===========================================================" -ForegroundColor Green
Write-Host "   DEPLOYMENT COMPLETE!" -ForegroundColor Green
Write-Host "   Live App:    https://$ProjectID.web.app" -ForegroundColor Cyan
Write-Host "   MCP Backend: $CloudRunUrl" -ForegroundColor Cyan
Write-Host "===========================================================`n" -ForegroundColor Green
