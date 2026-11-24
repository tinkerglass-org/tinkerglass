@echo off
rem tinkerglass dev CLI on Windows - see `tg help`. Needs Node >= 24 (runs the TypeScript directly).
node "%~dp0host\cli\src\main.ts" %*
