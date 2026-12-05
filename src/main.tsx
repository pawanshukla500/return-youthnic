import React from "react"
import ReactDOM from "react-dom/client"
import App from "./App"
import "./index.css"
import "./features.css"
import "./pages/scan/scan.css"
import "./pages/claims/overview.css"

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
