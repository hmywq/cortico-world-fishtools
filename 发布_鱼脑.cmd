@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo ============================================================
echo  Fish-brain  publish helper
echo  - publishes cortico-world-fishtools to npm
echo  - pushes this repo to GitHub
echo  You need: 1) an npm account  2) an empty GitHub repo named
echo             cortico-world-fishtools
echo ============================================================
echo.

set /p GHUSER=GitHub username (e.g. xiangxin): 
if "%GHUSER%"=="" ( echo No username, aborted. & pause & exit /b 1 )

echo.
echo [1/4] npm login (a browser window will open) ...
call npm login
if errorlevel 1 goto fail

echo.
echo [2/4] npm publish ...
call npm publish
if errorlevel 1 goto fail

echo.
echo [3/4] wire up git remote ...
git remote remove origin 2>nul
git remote add origin https://github.com/%GHUSER%/cortico-world-fishtools.git
git branch -M main

echo.
echo [4/4] git push (Git Credential Manager may ask you to sign in) ...
git push -u origin main
if errorlevel 1 goto fail

echo.
echo ============================================================
echo  DONE
echo   npm    : https://www.npmjs.com/package/cortico-world-fishtools
echo   github : https://github.com/%GHUSER%/cortico-world-fishtools
echo ============================================================
pause
exit /b 0

:fail
echo.
echo FAILED at the step above. Nothing was lost - just fix it and run again.
pause
exit /b 1
