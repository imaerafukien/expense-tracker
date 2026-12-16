# =============================================================================
# Automated Multi-Environment Deployment Script: Expense Tracker + Cloud Run MCP
# Config loaded from gitignored deploy.local.json (copy from deploy.example.json)
# Supports: -Environment staging (default) | -Environment prod
# =============================================================================

param (
    [Parameter(Mandatory=$false)]
    [ValidateSet("staging", "prod")]
    [string]$Environment = "staging",
    [Parameter(Mandatory=$false)]
    [string]$ConfigPath = (Join-Path $PSScriptRoot "deploy.local.json")
)

if (-not (Test-Path $ConfigPath)) {
    Write-Error "Missing deployment config at '$ConfigPath'. Copy deploy.example.json to deploy.local.json and fill in your Firebase project values."
    exit 1
}

$DeployConfig = Get-Content $ConfigPath -Raw | ConvertFrom-Json
$ProjectID = $DeployConfig.projectId
$Region = if ($DeployConfig.region) { $DeployConfig.region } else { "us-central1" }
$WebCfg = $DeployConfig.firebaseWebConfig

if (-not $ProjectID -or -not $WebCfg -or -not $WebCfg.apiKey) {
    Write-Error "Invalid deployment config in '$ConfigPath': projectId and firebaseWebConfig.apiKey are required."
    exit 1
}

if ($Environment -eq "staging") {
    $ServiceName = "expense-tracker-mcp-staging"
    $DbId = "staging-db"
    $HostingTarget = "staging"
    $AppEnv = "staging"
    $AllowedEmail = if ($DeployConfig.stagingAllowedEmail) { $DeployConfig.stagingAllowedEmail } else { "" }
    Write-Host "`n===========================================================" -ForegroundColor Yellow
    Write-Host "   🚀 DEPLOYMENT TARGET: STAGING" -ForegroundColor Yellow
    Write-Host "   Backend Service:    $ServiceName" -ForegroundColor White
    Write-Host "   Firestore Database: $DbId" -ForegroundColor White
    Write-Host "   Authorized Tester:  $AllowedEmail" -ForegroundColor White
    Write-Host "   Hosting Channel:    $HostingTarget" -ForegroundColor White
    Write-Host "===========================================================`n" -ForegroundColor Yellow
} else {
    $ServiceName = "expense-tracker-mcp"
    $DbId = "(default)"
    $HostingTarget = "live"
    $AppEnv = "production"
    $AllowedEmail = ""
    Write-Host "`n===========================================================" -ForegroundColor Green
    Write-Host "   🌟 DEPLOYMENT TARGET: PRODUCTION" -ForegroundColor Green
    Write-Host "   Backend Service:    $ServiceName" -ForegroundColor White
    Write-Host "   Firestore Database: $DbId" -ForegroundColor White
    Write-Host "   Hosting:            Live Production" -ForegroundColor White
    Write-Host "===========================================================`n" -ForegroundColor Green
}

Write-Host "[1/4] Ensuring Google Cloud & Firebase Authentication..." -ForegroundColor Cyan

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

Write-Host "`n[2/4] Deploying MCP Backend ($ServiceName) to Google Cloud Run..." -ForegroundColor Cyan
Push-Location mcp-server
try {
    $envVars = "GOOGLE_CLOUD_PROJECT=$ProjectID,NODE_ENV=production,APP_ENV=$AppEnv,FIRESTORE_DATABASE_ID=$DbId,USE_FIREBASE_EMULATORS=false"
    if ($AllowedEmail) {
        $envVars += ",STAGING_ALLOWED_EMAIL=$AllowedEmail"
    }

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
        --set-env-vars $envVars `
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

Write-Host "`n[3/4] Building Frontend with Target Environment [$Environment]..." -ForegroundColor Cyan
$envContent = @"
VITE_FIREBASE_API_KEY=$($WebCfg.apiKey)
VITE_FIREBASE_AUTH_DOMAIN=$($WebCfg.authDomain)
VITE_FIREBASE_PROJECT_ID=$($WebCfg.projectId)
VITE_FIREBASE_STORAGE_BUCKET=$($WebCfg.storageBucket)
VITE_FIREBASE_MESSAGING_SENDER_ID=$($WebCfg.messagingSenderId)
VITE_FIREBASE_APP_ID=$($WebCfg.appId)
VITE_USE_FIREBASE_EMULATOR=false
VITE_MCP_SERVER_URL=$CloudRunUrl
VITE_FIRESTORE_DATABASE_ID=$DbId
VITE_APP_ENV=$AppEnv
"@

$localEnvBackup = $null
if (Test-Path ".env.local") {
    $localEnvBackup = Get-Content ".env.local" -Raw
}

try {
    Set-Content -Path ".env.production" -Value $envContent -Encoding Ascii
    Set-Content -Path ".env.local" -Value $envContent -Encoding Ascii
    npm run build
} finally {
    if ($null -ne $localEnvBackup) {
        Set-Content -Path ".env.local" -Value $localEnvBackup -Encoding Ascii
        Write-Host " Restored local development .env.local" -ForegroundColor DarkGray
    }
}

Write-Host "`n[4/5] Deploying Firestore Security Rules and Indexes..." -ForegroundColor Cyan
npx -y firebase-tools@latest deploy --only firestore:rules,firestore:indexes --project $ProjectID

Write-Host "`n[5/5] Deploying to Firebase Hosting ($HostingTarget)..." -ForegroundColor Cyan
if ($Environment -eq "staging") {
    npx -y firebase-tools@latest hosting:channel:deploy staging --project $ProjectID
} else {
    npx -y firebase-tools@latest deploy --only hosting --project $ProjectID
}

Write-Host "`n===========================================================" -ForegroundColor Green
Write-Host "   $($Environment.ToUpper()) DEPLOYMENT COMPLETE!" -ForegroundColor Green
if ($Environment -eq "staging") {
    Write-Host "   Staging Channel: npx firebase hosting:channel:list" -ForegroundColor Cyan
} else {
    Write-Host "   Live Production: https://$ProjectID.web.app" -ForegroundColor Cyan
}
Write-Host "   MCP Backend:     $CloudRunUrl" -ForegroundColor Cyan
Write-Host "   Database:        $DbId" -ForegroundColor Cyan
Write-Host "===========================================================`n" -ForegroundColor Green
