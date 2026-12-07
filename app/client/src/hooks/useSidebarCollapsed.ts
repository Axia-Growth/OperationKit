import { useCallback, useEffect, useState } from 'react'

/* The desktop sidebar's open / closed state (obj 902359). One per browser, in
   localStorage, so the choice survives a reload and every tab agrees. With no
   saved choice the sidebar starts open on a wide window and as an icon rail
   below 1024px (where the old CSS-only rail used to kick in). */

export const SIDEBAR_COLLAPSED_KEY = 'cc-sidebar-collapsed'
const WIDE_PX = 1024

export function readSidebarCollapsed(): boolean {
  try {
    const v = window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY)
    if (v === '1') return true
    if (v === '0') return false
  } catch {
    /* storage blocked (private mode): fall back to the width */
  }
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 && window.innerWidth < WIDE_PX
}

export function useSidebarCollapsed(): [boolean, () => void] {
  const [collapsed, setCollapsed] = useState<boolean>(readSidebarCollapsed)

  // Another tab toggled it: follow.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === SIDEBAR_COLLAPSED_KEY) setCollapsed(readSidebarCollapsed())
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const toggle = useCallback(() => {
    setCollapsed(prev => {
      const next = !prev
      try { window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0') } catch { /* not saved; still toggles */ }
      return next
    })
  }, [])

  return [collapsed, toggle]
}
