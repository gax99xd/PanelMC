#!/bin/bash
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Falta Node.js. Instálalo desde https://nodejs.org (versión LTS) y vuelve a abrir este archivo."
  open https://nodejs.org
  read -r -p "Pulsa Enter para cerrar"
  exit 1
fi
node server.js
