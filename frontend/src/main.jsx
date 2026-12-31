import React from 'react'
import { createRoot } from 'react-dom/client'
import './theme.css'
import { StoreProvider } from './state'
import App from './App'

createRoot(document.getElementById('root')).render(
  <StoreProvider><App /></StoreProvider>
)
