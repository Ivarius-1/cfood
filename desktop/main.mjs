import { app, BrowserWindow, utilityProcess, dialog } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

let backendProcess
let mainWindow
let isQuitting = false

app.setName('CFOOD')

const hasLock = app.requestSingleInstanceLock()

if (!hasLock) {
    app.quit()
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore()
            mainWindow.focus()
        }
    })
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 800,
        minWidth: 900,
        minHeight: 600,
        icon: path.join(import.meta.dirname, 'build', 'icon.png'),
        autoHideMenuBar: true,
        backgroundColor: '#f2f6fd',
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
        }
    })

    mainWindow.loadURL('http://127.0.0.1:39172')

    mainWindow.on('closed', () => {
        mainWindow = null
    })
}

function prepareDatabase(root, userDataPath) {
    const dbFileName = 'dev.db'

    const bundledDbPath = path.join(root, 'backend', 'dist', 'database', dbFileName)
    const targetDbPath = path.join(userDataPath, dbFileName)

    if (fs.existsSync(bundledDbPath) && !fs.existsSync(targetDbPath)) {
        fs.copyFileSync(bundledDbPath, targetDbPath)
    }

    return targetDbPath
}

function startBackend() {
    const root = app.isPackaged
        ? process.resourcesPath
        : path.join(__dirname, 'bundle')

    const envPath = app.isPackaged
        ? path.join(process.resourcesPath, '.env')
        : path.join(__dirname, '.env')

    if (fs.existsSync(envPath)) {
        process.loadEnvFile(envPath)
    }

    const userDataPath = app.getPath('userData')
    const targetDbPath = prepareDatabase(root, userDataPath)

    const backendRoot = app.isPackaged
        ? path.join(process.resourcesPath, 'app.asar.unpacked', 'bundle', 'backend')
        : path.join(__dirname, 'bundle', 'backend')

    const backendPath = path.join(backendRoot, 'dist', 'main.js')

    const frontendPath = path.join(root, 'frontend')
    const logPath = path.join(userDataPath, 'backend-error.log')

    fs.writeFileSync(logPath, '')

    backendProcess = utilityProcess.fork(
        backendPath,
        [],
        {
            cwd: userDataPath,
            stdio: 'pipe',
            env: {
                ...process.env,
                NODE_ENV: 'production',
                CFOOD_PORT: '39172',
                CFOOD_UI_DIR: frontendPath,
                DATABASE_URL: `file:${targetDbPath}`,
            }
        }
    )

    backendProcess.stdout?.on('data', (data) => {
        console.log('[NESTJS]', data.toString())
    })

    backendProcess.stderr?.on('data', (data) => {
        const msg = data.toString()
        console.error('[NESTJS ERROR]', msg)
        fs.appendFileSync(logPath, msg)
    })

    backendProcess.on('message', (message) => {
        if (message?.type === 'ready' && !mainWindow) {
            createWindow()
        }
    })

    backendProcess.on('exit', (code) => {
        console.error('Backend stopped:', code)

        if (!isQuitting && !mainWindow) {
            const errorDetails = fs.existsSync(logPath)
                ? fs.readFileSync(logPath, 'utf-8').slice(-600)
                : ''

            dialog.showErrorBox(
                'Ошибка CFOOD',
                `Не удалось запустить сервер приложения (код ${code}).\n\n${errorDetails}`
            )
            app.quit()
        }
    })
}

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

app.whenReady().then(() => {
    startBackend()
})

app.on('before-quit', () => {
    isQuitting = true
})

app.on('window-all-closed', () => {
    isQuitting = true
    if (backendProcess) {
        backendProcess.kill()
    }
    if (process.platform !== 'darwin') {
        app.quit()
    }
})
