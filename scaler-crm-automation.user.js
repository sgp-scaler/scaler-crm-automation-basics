// ==UserScript==
// @name         Scaler CRM - Combined Automation Claude
// @namespace    http://tampermonkey.net/
// @version      5.4
// @description  DNP (+notes) + Call Lead + OTG + WhatsApp DNP
// @match        https://sales.crm.scaler.com/*
// @match        https://web.whatsapp.com/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/sgp-scaler/scaler-crm-automation-basics/main/scaler-crm-automation.user.js
// @downloadURL  https://raw.githubusercontent.com/sgp-scaler/scaler-crm-automation-basics/main/scaler-crm-automation.user.js
// ==/UserScript==

(function () {
    'use strict';

    // Prevent duplicate initialization if the script is injected twice.
    if (window.__SCALER_CRM_COMBINED__) return;
    window.__SCALER_CRM_COMBINED__ = true;

    const SCRIPT_VERSION = '5.4';
    const CRM_ORIGIN = 'https://sales.crm.scaler.com';
    const WA_ORIGIN = 'https://web.whatsapp.com';
    const IS_CRM = window.location.origin === CRM_ORIGIN;
    const IS_WHATSAPP = window.location.origin === WA_ORIGIN;
    console.log(`[CRM Combined v${SCRIPT_VERSION}] Loaded on:`, window.location.hostname);

    // =========================================================
    // SHARED: TRACKING
    // - Old trackers (track-click / track-feature) get exactly the same pings
    //   as before, so the existing numbers keep counting.
    // - The new log-activity function gets one detailed row per action
    //   (who, which button, ok/failed) in the crm_usage_log table.
    // Pings are fire-and-forget and sent after the action: they never slow it down.
    // =========================================================

    const SUPABASE_FUNCTIONS_URL = 'https://zisxaykwhdfxvitbgsjq.supabase.co/functions/v1';
    const CLICK_TRACKER_URL = `${SUPABASE_FUNCTIONS_URL}/track-click`;
    const FEATURE_TRACKER_URL = `${SUPABASE_FUNCTIONS_URL}/track-feature`;
    const ACTIVITY_LOG_URL = `${SUPABASE_FUNCTIONS_URL}/log-activity`;

    function postJson(url, body, label) {
        fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            keepalive: true
        }).then(response => {
            if (!response.ok) console.warn('[CRM Combined] Tracking returned status:', response.status, label);
        }).catch(error => console.warn('[CRM Combined] Tracking failed:', label, error));
    }

    const trackClick = action => postJson(CLICK_TRACKER_URL, { action }, action);
    const trackFeature = action => postJson(FEATURE_TRACKER_URL, { action }, action);

    // =========================================================
    // SHARED: HELPERS
    // =========================================================

    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

    function isVisible(el) {
        if (!el || !el.isConnected || el.getClientRects().length === 0) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
    }

    /**
     * Resolves the moment fn() returns something truthy.
     * Watches DOM changes (and polls as a backup), so there is no fixed delay:
     * fast pages go instantly and slow pages get up to `timeout` ms.
     */
    function waitFor(fn, description, timeout = 15000) {
        return new Promise((resolve, reject) => {
            let finished = false;
            let frameQueued = false;

            const check = () => {
                frameQueued = false;
                if (finished) return;
                let value = null;
                try { value = fn(); } catch (e) { value = null; }
                if (value) {
                    finished = true;
                    cleanup();
                    resolve(value);
                }
            };

            const observer = new MutationObserver(() => {
                if (frameQueued) return;
                frameQueued = true;
                requestAnimationFrame(check);
            });
            const poll = setInterval(check, 100); // backup: rAF pauses in background tabs
            const timer = setTimeout(() => {
                if (finished) return;
                finished = true;
                cleanup();
                reject(new Error(`Timed out waiting for ${description}`));
            }, timeout);

            function cleanup() {
                observer.disconnect();
                clearInterval(poll);
                clearTimeout(timer);
            }

            observer.observe(document.documentElement, {
                childList: true, subtree: true, attributes: true, characterData: true
            });
            check();
        });
    }

    function normalizePhone(phone) {
        return String(phone || '').replace(/\D/g, '');
    }

    function showToast(text, duration = 5000) {
        document.getElementById('scaler-crm-toast')?.remove();
        const toast = document.createElement('div');
        toast.id = 'scaler-crm-toast';
        toast.textContent = text;
        Object.assign(toast.style, {
            position: 'fixed', left: '50%', bottom: '150px', transform: 'translateX(-50%)',
            zIndex: '2147483647', padding: '12px 18px', borderRadius: '10px',
            background: '#111827', color: '#fff', fontFamily: 'Arial, sans-serif',
            fontSize: '13px', fontWeight: '600', boxShadow: '0 8px 30px rgba(0,0,0,0.35)',
            maxWidth: '80vw', whiteSpace: 'pre-line'
        });
        document.body.appendChild(toast);
        setTimeout(() => toast.remove(), duration);
    }

    // =========================================================
    // CRM SIDE
    // =========================================================

    if (IS_CRM) {

        // ---------------- CRM form helpers ----------------

        function findButton(text, { exact = true, root = document } = {}) {
            return [...root.querySelectorAll('button')].find(btn =>
                isVisible(btn) &&
                !btn.disabled &&
                !btn.classList.contains('scaler-crm-btn') &&
                (exact ? btn.textContent.trim() === text : btn.textContent.includes(text))
            ) || null;
        }

        // Finds an open drawer by its title ("Call Attempted", "Add Note", ...).
        function getDrawer(title = 'Call Attempted') {
            return [...document.querySelectorAll('.ant-drawer-content')].find(el =>
                isVisible(el) &&
                el.querySelector('.ant-drawer-title')?.textContent.trim() === title
            ) || null;
        }

        function normalizeLabel(text) {
            return text.replace(/\*/g, '').replace(/:/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
        }

        function itemByLabel(root, names) {
            const expected = names.map(normalizeLabel);
            const label = [...root.querySelectorAll('.ant-form-item-label label')]
                .find(el => expected.includes(normalizeLabel(el.textContent)));
            return label?.closest('.ant-form-item') || null;
        }

        async function openCallAttemptedDrawer() {
            const processes = await waitFor(
                () => findButton('Processes', { exact: false }),
                'Processes button'
            );
            processes.click();

            const option = await waitFor(
                () => [...document.querySelectorAll('.ant-dropdown-menu-item, [role="menuitem"]')]
                    .find(el => isVisible(el) && el.textContent.includes('Call Attempted')),
                'Call Attempted option'
            );
            option.click();

            return waitFor(() => getDrawer('Call Attempted'), 'Call Attempted form');
        }

        async function selectRadio(root, labelNames, value) {
            const findInput = () => {
                const item = itemByLabel(root, labelNames);
                if (!item) return null;
                return [...item.querySelectorAll('input[type="radio"]')]
                    .find(el => el.value === value) || null;
            };

            const input = await waitFor(findInput, `${labelNames[0]} option "${value}"`);
            if (!input.checked) {
                (input.closest('label') || input).click();
            }
            await waitFor(() => findInput()?.checked, `${labelNames[0]} = ${value}`, 5000);
            console.log(`[CRM Combined] ${labelNames[0]}: ${value}`);
        }

        async function setTextValue(el, value) {
            const proto = el instanceof HTMLTextAreaElement
                ? HTMLTextAreaElement.prototype
                : HTMLInputElement.prototype;
            Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            await waitFor(() => el.value === value, `text "${value}" to be set`, 3000);
        }

        function formErrors(root) {
            return [...root.querySelectorAll('.ant-form-item-explain-error')]
                .filter(isVisible).map(el => el.textContent.trim()).filter(Boolean);
        }

        // A field can look filled but the form's memory of it is empty (it was
        // prefilled while the form was resetting). Re-announce its value.
        function resyncFilledErrorFields(root) {
            root.querySelectorAll('.ant-form-item-has-error').forEach(item => {
                item.querySelectorAll('input:not([type="radio"]):not([type="checkbox"]), textarea').forEach(el => {
                    if (!el.value) return;
                    const value = el.value;
                    const proto = el instanceof HTMLTextAreaElement
                        ? HTMLTextAreaElement.prototype
                        : HTMLInputElement.prototype;
                    el._valueTracker?.setValue('');
                    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                });
            });
        }

        // The CRM prefills some fields (e.g. Learner's Email ID) a moment after
        // the form opens; give it up to 3s so we don't submit before that.
        async function waitForPrefill(root) {
            const prefillMissing = () => [...root.querySelectorAll('.ant-form-item')].some(item => {
                const label = item.querySelector('.ant-form-item-label label')?.textContent || '';
                if (!/e-?mail/i.test(label)) return false;
                const input = item.querySelector('input:not([type="radio"]):not([type="checkbox"])');
                return !!input && isVisible(input) && !input.value;
            });
            await waitFor(() => !root.querySelector('.ant-spin-spinning'), 'form to finish loading', 5000).catch(() => {});
            await waitFor(() => !prefillMissing(), 'prefilled fields', 3000).catch(() => {});
        }

        // Clicks Submit and waits for the drawer to close. If the form shows a
        // validation error (nothing was saved), fix what we can and try again.
        async function submitDrawer(root, title = 'Call Attempted') {
            await waitForPrefill(root);

            for (let attempt = 1; attempt <= 3; attempt++) {
                const submit = await waitFor(
                    () => findButton('Submit', { root }),
                    'Submit button to be enabled',
                    5000
                );
                submit.click();

                const closed = await waitFor(() => !getDrawer(title), `"${title}" to close`, 4000)
                    .catch(() => false);
                if (closed) return;

                const errors = formErrors(root);
                if (!errors.length) {
                    // No validation error: it's probably still saving. Wait, never double-submit.
                    await waitFor(() => !getDrawer(title), `"${title}" to close after Submit`, 8000);
                    return;
                }

                console.warn(`[CRM Combined] "${title}" submit attempt ${attempt} blocked:`, errors);
                resyncFilledErrorFields(root);
                await sleep(600);
            }

            throw new Error(`"${title}" was not submitted. The form says:\n- ${formErrors(root).join('\n- ')}`);
        }

        // =========================================================
        // WHO IS USING IT
        // Name + email are read from the CRM's avatar menu (top right).
        // The menu is opened invisibly once per page load, then closed.
        // =========================================================

        const IDENTITY_KEY = 'scalerCrm.identity';
        const USER_INFO_SELECTOR = '[class*="_userInfoContent_"]';
        const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

        function loadIdentity() {
            try {
                const saved = JSON.parse(localStorage.getItem(IDENTITY_KEY) || 'null');
                return saved && (saved.name || saved.email) ? saved : null;
            } catch (e) {
                return null;
            }
        }

        let identity = loadIdentity();

        function rememberIdentity(info) {
            if (!info) return;
            identity = info;
            try { localStorage.setItem(IDENTITY_KEY, JSON.stringify(info)); } catch (e) { /* ignore */ }
        }

        // Works even when the menu is closed: once opened, the CRM keeps it in the page.
        function readIdentityFromMenu() {
            const box = document.querySelector(USER_INFO_SELECTOR);
            if (!box) return null;
            const name = box.querySelector('[class*="_nameTitle_"]')?.textContent.trim() || '';
            const email = [...box.querySelectorAll('span')]
                .map(el => el.textContent.trim())
                .find(text => EMAIL_PATTERN.test(text)) || '';
            return name || email ? { name, email: email.toLowerCase() } : null;
        }

        function findAvatarButton() {
            return [...document.querySelectorAll('button.ant-dropdown-trigger')]
                .find(btn => isVisible(btn) && btn.querySelector('.ant-avatar')) || null;
        }

        function isUserMenuOpen() {
            const dropdown = document.querySelector(USER_INFO_SELECTOR)?.closest('.ant-dropdown');
            return !!dropdown && !dropdown.classList.contains('ant-dropdown-hidden') && isVisible(dropdown);
        }

        async function probeIdentity() {
            const fromPage = readIdentityFromMenu();
            if (fromPage) {
                rememberIdentity(fromPage);
                return identity;
            }

            const avatar = await waitFor(findAvatarButton, 'CRM avatar button', 20000).catch(() => null);
            if (!avatar) {
                console.warn('[CRM Combined] Avatar button not found; using saved name:', identity?.name || 'unknown');
                return identity;
            }

            // Keep the menu invisible while we read it.
            const hide = document.createElement('style');
            hide.textContent = `.ant-dropdown:has(${USER_INFO_SELECTOR}) {
                opacity: 0 !important; pointer-events: none !important; transition: none !important; }`;
            document.head.appendChild(hide);

            try {
                avatar.click();
                const info = await waitFor(readIdentityFromMenu, 'user info in avatar menu', 3000).catch(() => null);
                if (info) rememberIdentity(info);
                else console.warn('[CRM Combined] Could not read name from avatar menu; using saved name.');
            } finally {
                if (isUserMenuOpen()) avatar.click();
                const closed = await waitFor(() => !isUserMenuOpen(), 'avatar menu to close', 1500).catch(() => false);
                if (!closed) {
                    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
                }
                await sleep(400); // let the close animation finish while still hidden
                hide.remove();
            }

            console.log('[CRM Combined] Logged in as:', identity?.name || 'unknown', identity?.email || '');
            return identity;
        }

        let identityCheck = null;
        function refreshIdentity() {
            if (!identityCheck) {
                identityCheck = probeIdentity()
                    .catch(err => { console.warn('[CRM Combined] Identity check failed:', err); return identity; })
                    .finally(() => { identityCheck = null; });
            }
            return identityCheck;
        }

        // =========================================================
        // ACTIVITY LOG (new) + old trackers
        // action: DNP | CALL_LEAD | OTG | WHATSAPP_DNP
        // detail: which button, e.g. "DNP 2x", "Busy 1x", "SWO", "Student"
        // =========================================================

        const LEGACY_TRACKERS = {
            DNP: () => trackClick('DNP'),
            CALL_LEAD: () => trackClick('CALL_LEAD'),
            OTG: () => trackFeature('OTG_BUTTON'),
            WHATSAPP_DNP: () => trackFeature('WHATSAPP_DNP')
        };

        async function logActivity(action, detail, status, error) {
            const fromPage = readIdentityFromMenu();
            if (fromPage) rememberIdentity(fromPage);
            // A click in the first seconds after page load: give the name check a moment.
            if (!identity) await Promise.race([refreshIdentity(), sleep(3000)]);

            postJson(ACTIVITY_LOG_URL, {
                action,
                detail: detail || null,
                status,
                error: error ? String(error).slice(0, 300) : null,
                bda_name: identity?.name || 'unknown',
                bda_email: identity?.email || null,
                script_version: SCRIPT_VERSION
            }, `${action} / ${detail} (${status})`);
        }

        function trackSuccess(action, detail) {
            LEGACY_TRACKERS[action]?.();
            logActivity(action, detail, 'ok');
        }

        function trackFailure(action, detail, err) {
            logActivity(action, detail, 'failed', err?.message || err);
        }

        // ---------------- Look & feel ----------------

        const ACCENTS = {
            dnp: { color: '#6366f1', soft: 'rgba(99,102,241,.12)' },
            call: { color: '#0ea5e9', soft: 'rgba(14,165,233,.14)' },
            otg: { color: '#f43f5e', soft: 'rgba(244,63,94,.12)' },
            whatsapp: { color: '#22c55e', soft: 'rgba(34,197,94,.12)' }
        };

        function injectStyles() {
            if (document.getElementById('scaler-crm-styles')) return;
            const style = document.createElement('style');
            style.id = 'scaler-crm-styles';
            style.textContent = `
                .scaler-crm-btn {
                    position: fixed; z-index: 999999;
                    display: inline-flex; align-items: center; gap: 9px;
                    height: 40px; padding: 0 16px 0 14px;
                    border-radius: 10px; border: 1px solid rgba(255,255,255,.08);
                    background: linear-gradient(180deg, #1f2937 0%, #111827 100%);
                    color: #f9fafb; cursor: pointer;
                    font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
                    letter-spacing: .2px; white-space: nowrap;
                    box-shadow: 0 1px 2px rgba(0,0,0,.25), 0 8px 20px -6px rgba(17,24,39,.45);
                    transition: transform .12s ease, box-shadow .12s ease, background .12s ease;
                }
                .scaler-crm-btn::before {
                    content: ''; width: 8px; height: 8px; border-radius: 50%; flex: none;
                    background: var(--scm-accent); box-shadow: 0 0 0 3px var(--scm-accent-soft);
                }
                .scaler-crm-btn:hover:not(:disabled) {
                    background: linear-gradient(180deg, #273244 0%, #161e2e 100%);
                    transform: translateY(-1px);
                    box-shadow: 0 2px 4px rgba(0,0,0,.25), 0 12px 24px -8px rgba(17,24,39,.55);
                }
                .scaler-crm-btn:active:not(:disabled) { transform: translateY(0); }
                .scaler-crm-btn:disabled { cursor: wait; opacity: .75; }
                .scaler-crm-btn.is-busy::after {
                    content: ''; width: 12px; height: 12px; border-radius: 50%; flex: none; margin-left: auto;
                    border: 2px solid rgba(255,255,255,.25); border-top-color: #fff;
                    animation: scm-spin .7s linear infinite;
                }
                .scaler-crm-btn .scm-caret { opacity: .55; font-size: 10px; margin-left: auto; }
                @keyframes scm-spin { to { transform: rotate(360deg); } }
                @keyframes scm-pop { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }

                .scaler-crm-menu {
                    position: fixed; z-index: 1000000; min-width: 290px; padding: 10px;
                    background: #fff; color: #111827;
                    border: 1px solid #e5e7eb; border-radius: 12px;
                    box-shadow: 0 16px 40px -8px rgba(17,24,39,.25), 0 2px 6px rgba(17,24,39,.06);
                    font: 13px/1.3 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
                    animation: scm-pop .12s ease-out;
                }
                .scm-title {
                    padding: 2px 4px 8px; font-size: 11px; font-weight: 700;
                    letter-spacing: .6px; text-transform: uppercase; color: #6b7280;
                }
                .scm-row {
                    display: grid; grid-template-columns: 84px repeat(3, 1fr);
                    gap: 6px; align-items: center; padding: 3px 2px;
                }
                .scm-row-label { font-weight: 600; color: #374151; padding-left: 2px; }
                .scm-chip, .scm-item, .scm-wide {
                    cursor: pointer; font: inherit; font-weight: 600; color: #1f2937;
                    border: 1px solid #e5e7eb; background: #f9fafb; border-radius: 8px;
                    transition: background .1s ease, border-color .1s ease, color .1s ease;
                }
                .scm-chip { height: 32px; padding: 0 6px; }
                .scm-chip.scm-span-all { grid-column: 2 / -1; }
                .scm-chip:hover, .scm-item:hover {
                    background: var(--scm-accent-soft); border-color: var(--scm-accent); color: var(--scm-accent);
                }
                .scm-divider { height: 1px; background: #f0f1f3; margin: 8px 2px; }
                .scm-wide {
                    display: block; width: 100%; height: 36px; background: #fff;
                    border-color: #d1d5db; color: #374151;
                }
                .scm-wide:hover { background: #111827; border-color: #111827; color: #fff; }
                .scm-item {
                    display: block; width: 100%; height: 36px; padding: 0 12px; margin: 4px 0;
                    text-align: left;
                }
            `;
            document.head.appendChild(style);
        }

        // ---------------- Fixed buttons + menus ----------------

        function createFixedButton({ id, text, top, right, width, accent, caret = false }) {
            const existing = document.getElementById(id);
            if (existing) return existing;

            const btn = document.createElement('button');
            btn.id = id;
            btn.type = 'button';
            btn.className = 'scaler-crm-btn';
            btn.dataset.label = text;
            btn.dataset.caret = caret ? '1' : '';
            btn.style.top = `${top}px`;
            btn.style.right = `${right}px`;
            btn.style.width = `${width}px`;
            btn.style.setProperty('--scm-accent', ACCENTS[accent].color);
            btn.style.setProperty('--scm-accent-soft', ACCENTS[accent].soft);
            renderLabel(btn, text);
            document.body.appendChild(btn);
            return btn;
        }

        function renderLabel(btn, text) {
            btn.textContent = text;
            if (btn.dataset.caret) {
                const caret = document.createElement('span');
                caret.className = 'scm-caret';
                caret.textContent = '▼';
                btn.appendChild(caret);
            }
        }

        function setBusy(btn, busy, busyText) {
            btn.disabled = busy;
            btn.classList.toggle('is-busy', busy);
            if (busy && busyText) btn.textContent = busyText;
            else renderLabel(btn, btn.dataset.label);
        }

        // Runs one automation with the button locked, then logs it (ok or failed).
        async function runAction(btn, name, fn, track) {
            if (btn.disabled) return;
            setBusy(btn, true);
            try {
                await fn();
                if (track) trackSuccess(track.action, track.detail);
            } catch (err) {
                console.error(`[CRM Combined] ${name} stopped:`, err);
                if (track) trackFailure(track.action, track.detail, err);
                alert(`${name} stopped.\n\n${err.message}\n\nPlease check the CRM form.`);
            } finally {
                setBusy(btn, false);
            }
        }

        function closeAllMenus() {
            document.querySelectorAll('.scaler-crm-menu').forEach(menu => menu.remove());
        }

        function toggleMenu(anchor, menuId, title, build) {
            if (document.getElementById(menuId)) {
                closeAllMenus();
                return;
            }
            closeAllMenus();

            const rect = anchor.getBoundingClientRect();
            const menu = document.createElement('div');
            menu.id = menuId;
            menu.className = 'scaler-crm-menu';
            menu.style.top = `${rect.bottom + 8}px`;
            menu.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
            menu.style.setProperty('--scm-accent', anchor.style.getPropertyValue('--scm-accent'));
            menu.style.setProperty('--scm-accent-soft', anchor.style.getPropertyValue('--scm-accent-soft'));

            const heading = document.createElement('div');
            heading.className = 'scm-title';
            heading.textContent = title;
            menu.appendChild(heading);

            build(menu);
            document.body.appendChild(menu);
        }

        function menuButton(text, onClick, className) {
            const option = document.createElement('button');
            option.type = 'button';
            option.className = className;
            option.textContent = text;
            option.addEventListener('click', event => {
                event.stopPropagation();
                closeAllMenus();
                onClick();
            });
            return option;
        }

        document.addEventListener('click', event => {
            if (!event.target.closest('.scaler-crm-menu, .scaler-crm-btn')) closeAllMenus();
        });

        // =========================================================
        // NOTES (Notes & Tasks tab → + Note → Add Note drawer)
        // =========================================================

        const NOTES_TAB_KEY = 'Notes & Tasks';

        function getNotesTab() {
            return [...document.querySelectorAll('.ant-tabs-tab')]
                .find(tab => tab.getAttribute('data-node-key') === NOTES_TAB_KEY)
                ?.querySelector('.ant-tabs-tab-btn') || null;
        }

        // The "Notes" card (not "Tasks") inside the Notes & Tasks tab.
        function getNotesCard() {
            return [...document.querySelectorAll('.ant-card')].find(card =>
                isVisible(card) &&
                card.querySelector(':scope > .ant-card-head .ant-card-head-title')
                    ?.textContent.trim() === 'Notes'
            ) || null;
        }

        // Finds the live Quill editor object behind a .ql-editor element.
        // Quill 1 stores it on the container; with Quill 2 / react-quill we walk
        // React's component tree up to the ReactQuill component and ask it.
        function getQuill(editor) {
            const container = editor.closest('.ql-container');
            if (container?.__quill) return container.__quill;

            const candidates = [editor.closest('.quill'), container, editor].filter(Boolean);
            for (const el of candidates) {
                const key = Object.keys(el).find(k =>
                    k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
                let fiber = key ? el[key] : null;
                for (let depth = 0; fiber && depth < 40; depth++, fiber = fiber.return) {
                    const node = fiber.stateNode;
                    if (!node || node instanceof Node) continue;
                    try {
                        if (typeof node.getEditor === 'function') {
                            const quill = node.getEditor();
                            if (quill?.setText) return quill;
                        }
                        if (node.editor?.setText) return node.editor;
                    } catch (e) { /* not mounted yet */ }
                }
            }
            return null;
        }

        const quillText = (editor, quill) =>
            (quill ? quill.getText() : editor.innerText).replace(/\s+/g, ' ').trim();

        // Puts `text` into the Add Note editor so the CRM's React state sees it.
        async function fillQuill(editor, text) {
            const wanted = text.replace(/\s+/g, ' ').trim();

            // 1. Through Quill itself (most reliable: React gets a normal change event).
            const quill = await waitFor(() => getQuill(editor), 'note editor', 2000).catch(() => null);
            if (quill) {
                quill.setText(text, 'user');
                quill.setSelection(quill.getLength(), 0, 'user');
                if (await waitFor(() => quillText(editor, quill) === wanted, 'note text', 2000).catch(() => false)) {
                    console.log('[NOTE] Text set via Quill.');
                    return;
                }
            }

            // 2. Type it like a user. Wait for the drawer to finish opening first,
            //    otherwise the drawer steals focus back from the editor.
            await sleep(400);
            ['mousedown', 'mouseup', 'click'].forEach(type =>
                editor.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true })));
            editor.focus();
            const range = document.createRange();
            range.selectNodeContents(editor);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            document.execCommand('insertText', false, text);
            if (await waitFor(() => quillText(editor, quill) === wanted, 'note text', 1500).catch(() => false)) {
                console.log('[NOTE] Text typed into editor.');
                return;
            }

            // 3. Last resort: write the paragraphs; Quill picks up DOM changes.
            editor.innerHTML = '';
            text.split('\n').forEach(line => {
                const p = document.createElement('p');
                if (line) p.textContent = line;
                else p.appendChild(document.createElement('br'));
                editor.appendChild(p);
            });
            editor.dispatchEvent(new Event('input', { bubbles: true }));
            await waitFor(() => quillText(editor, quill) === wanted,
                'the note text to appear in the Add Note box (note was NOT submitted)', 3000);
        }

        async function addNote(text) {
            console.log('[NOTE] Adding:', text);

            const tab = await waitFor(getNotesTab, 'Notes & Tasks tab');
            if (tab.getAttribute('aria-selected') !== 'true') tab.click();
            await waitFor(() => getNotesTab()?.getAttribute('aria-selected') === 'true', 'Notes & Tasks tab to open', 5000);

            const addBtn = await waitFor(
                () => {
                    const card = getNotesCard();
                    return card && findButton('Note', {
                        exact: false,
                        root: card.querySelector('.ant-card-head') || card
                    });
                },
                '"+ Note" button'
            );
            addBtn.click();

            const drawer = await waitFor(() => getDrawer('Add Note'), 'Add Note form');
            const editor = await waitFor(
                () => drawer.querySelector('.ql-editor[contenteditable="true"]'),
                'note text box'
            );
            await fillQuill(editor, text);
            await sleep(250); // let the CRM's form state catch up before Submit

            await submitDrawer(drawer, 'Add Note');
            console.log('[NOTE] Saved ✅');
        }

        // =========================================================
        // DNP (+ NOTES)
        // 1. Notes & Tasks → + Note → type note → Submit
        // 2. Processes → Call Attempted → Call Connected: No → Submit
        // 3. Log it (action DNP, detail = the note, e.g. "Busy 2x")
        // =========================================================

        // Edit these to change the menu. `note` is the text written to the CRM;
        // with counts it becomes "<note> 1x", "<note> 2x", ...
        const DNP_OPTIONS = [
            { label: 'DNP', note: 'DNP', counts: [1, 2, 3] },
            { label: 'Fwd to VM', note: 'Fwd to voicemail', counts: [1, 2] },
            { label: 'Busy', note: 'Busy', counts: [1, 2] },
            { label: 'SWO', note: 'SWO', counts: null }
        ];

        async function processDNP(noteText) {
            console.log('[DNP] Start', noteText ? `with note "${noteText}"` : 'without note');

            if (noteText) await addNote(noteText);

            try {
                const root = await openCallAttemptedDrawer();
                await selectRadio(root, ['Call Connected'], 'No');
                await submitDrawer(root, 'Call Attempted');
            } catch (err) {
                if (noteText) {
                    err.message = `Note "${noteText}" WAS saved, but the DNP (Call Attempted) was NOT submitted.\n\n${err.message}`;
                }
                throw err;
            }

            console.log('[DNP] Done ✅');
        }

        function buildDnpMenu(menu, dnpBtn) {
            const runDnp = note => runAction(dnpBtn, 'DNP', () => processDNP(note), {
                action: 'DNP',
                detail: note || 'No note'
            });

            DNP_OPTIONS.forEach(option => {
                const row = document.createElement('div');
                row.className = 'scm-row';

                const label = document.createElement('span');
                label.className = 'scm-row-label';
                label.textContent = option.label;
                row.appendChild(label);

                if (option.counts) {
                    option.counts.forEach(count => {
                        row.appendChild(menuButton(`${count}x`, () => runDnp(`${option.note} ${count}x`), 'scm-chip'));
                    });
                } else {
                    row.appendChild(menuButton(option.label, () => runDnp(option.note), 'scm-chip scm-span-all'));
                }

                menu.appendChild(row);
            });

            const divider = document.createElement('div');
            divider.className = 'scm-divider';
            menu.appendChild(divider);
            menu.appendChild(menuButton('DNP without note', () => runDnp(null), 'scm-wide'));
        }

        // =========================================================
        // CALL LEAD
        // Call Lead → Call → OK (each step fires as soon as it appears)
        // =========================================================

        async function callLead() {
            const callLeadButton = await waitFor(() => findButton('Call Lead'), 'Call Lead button', 10000);
            callLeadButton.click();

            const callButton = await waitFor(() => findButton('Call'), 'Call confirmation button', 10000);
            callButton.click();

            const okButton = await waitFor(() => findButton('OK'), 'OK button', 20000);
            okButton.click();

            console.log('[CALL] Done ✅');
        }

        // =========================================================
        // OTG
        // Same steps as the original (working) OTG button. The short pauses
        // let the CRM form re-render between steps; don't remove them.
        // Changes vs the original: no confirm popup, shorter pauses.
        // =========================================================

        const OTG_ACTION_DELAY = 250; // ms; raise back to 350 if OTG ever gets flaky

        const OTG_REASONS = [
            { label: 'Student', value: 'Student / No degree' },
            { label: 'No English Proficiency', value: 'No English proficiency' },
            { label: 'Irrelevant Profile', value: 'Irrelevant profile to any Scaler Program' },
            { label: 'Unemployed', value: 'Unemployed' }
        ];

        const otgRadioInput = (root, labelNames, value) => {
            const item = itemByLabel(root, labelNames);
            return item
                ? [...item.querySelectorAll('input.ant-radio-button-input, input[type="radio"]')]
                    .find(el => el.value === value) || null
                : null;
        };

        async function otgSelectRadio(root, labelNames, value) {
            await waitFor(() => otgRadioInput(root, labelNames, value),
                `${labelNames[0]} radio option "${value}"`, 9000);
            await sleep(OTG_ACTION_DELAY);

            const input = otgRadioInput(root, labelNames, value);
            if (!input) throw new Error(`Radio input "${value}" disappeared from ${labelNames[0]}`);

            if (!input.checked) {
                const wrapper = input.closest('label.ant-radio-button-wrapper, label.ant-radio-wrapper, label');
                if (!wrapper) throw new Error(`Clickable radio wrapper not found for ${labelNames[0]}: ${value}`);
                wrapper.click();
                await sleep(OTG_ACTION_DELAY);
            }

            await waitFor(() => otgRadioInput(root, labelNames, value)?.checked,
                `${labelNames[0]} = ${value}`, 5000);
            console.log(`[OTG] Selected ${labelNames[0]}: ${value}`);
        }

        async function otgSetConversation(root) {
            const item = await waitFor(() => itemByLabel(root, ['Conversation Details']), 'Conversation Details');
            await sleep(OTG_ACTION_DELAY);

            const textarea = item.querySelector('textarea');
            if (!textarea) throw new Error('Conversation Details textarea not found');

            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'OTG');
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
            textarea.dispatchEvent(new Event('change', { bubbles: true }));
            await sleep(OTG_ACTION_DELAY);

            await waitFor(() => textarea.value === 'OTG', 'OTG conversation text');
            console.log('[OTG] Conversation Details: OTG');
        }

        async function otgSetJunkReason(root, value) {
            const item = await waitFor(() => itemByLabel(root, ['Reason for Junk']), 'Reason for Junk');
            await sleep(OTG_ACTION_DELAY);

            const select = item.querySelector('.ant-select');
            if (!select) throw new Error('Reason for Junk dropdown not found');

            const selector = select.querySelector('.ant-select-selector') || select;
            const searchInput = select.querySelector('input.ant-select-selection-search-input');
            if (searchInput) searchInput.focus();

            selector.dispatchEvent(new MouseEvent('mousedown', {
                bubbles: true, cancelable: true, view: window, button: 0, buttons: 1
            }));
            await sleep(OTG_ACTION_DELAY);
            selector.dispatchEvent(new MouseEvent('mouseup', {
                bubbles: true, cancelable: true, view: window, button: 0
            }));
            selector.dispatchEvent(new MouseEvent('click', {
                bubbles: true, cancelable: true, view: window, button: 0
            }));

            const visibleDropdowns = () => [...document.querySelectorAll('.ant-select-dropdown')]
                .filter(d => !d.classList.contains('ant-select-dropdown-hidden') && isVisible(d));

            await waitFor(() =>
                select.classList.contains('ant-select-open') ||
                select.getAttribute('aria-expanded') === 'true' ||
                visibleDropdowns().length > 0,
            'Reason for Junk dropdown to open', 7000);

            const option = await waitFor(() => {
                for (const dropdown of visibleDropdowns()) {
                    const found = [...dropdown.querySelectorAll('.rc-virtual-list-holder-inner .ant-select-item-option')]
                        .find(el => el.getAttribute('title') === value && isVisible(el));
                    if (found) return found;
                }
                return null;
            }, `visible junk reason option "${value}"`, 7000);

            await sleep(OTG_ACTION_DELAY);
            console.log('[OTG] Clicking junk reason:', value);
            option.click();
            await sleep(OTG_ACTION_DELAY);

            await waitFor(
                () => select.querySelector('.ant-select-selection-item')?.textContent.trim() === value,
                `junk reason selected: ${value}`, 5000
            );
            console.log('[OTG] Reason selected:', value);
        }

        async function runOTG(reason) {
            console.log('[OTG] Starting:', reason.value);

            const root = await openCallAttemptedDrawer();
            await sleep(OTG_ACTION_DELAY);

            await otgSelectRadio(root, ['Call Connected'], 'Yes');
            await otgSelectRadio(root, ['Lead Vertical'], 'Academy');
            await otgSetConversation(root);
            await otgSelectRadio(root, ['Target Group'], 'No');
            await otgSetJunkReason(root, reason.value);

            const valid =
                itemByLabel(root, ['Call Connected'])?.querySelector('input[value="Yes"]')?.checked &&
                itemByLabel(root, ['Lead Vertical'])?.querySelector('input[value="Academy"]')?.checked &&
                itemByLabel(root, ['Conversation Details'])?.querySelector('textarea')?.value === 'OTG' &&
                itemByLabel(root, ['Target Group'])?.querySelector('input[value="No"]')?.checked &&
                itemByLabel(root, ['Reason for Junk'])?.querySelector('.ant-select-selection-item')
                    ?.textContent.trim() === reason.value;

            if (!valid) throw new Error('Final field validation failed. Submit was not attempted.');
            console.log('[OTG] All fields validated. Submitting…');

            await submitDrawer(root, 'Call Attempted');
            console.log(`[OTG] Submitted: ${reason.label}`);
        }

        function buildOtgMenu(menu, otgBtn) {
            OTG_REASONS.forEach(reason => {
                menu.appendChild(menuButton(
                    reason.label,
                    () => runAction(otgBtn, 'OTG automation', () => runOTG(reason), {
                        action: 'OTG',
                        detail: reason.label
                    }),
                    'scm-item'
                ));
            });
        }

        // =========================================================
        // WHATSAPP DNP (CRM side)
        // Re-uses the WhatsApp tab this script opened, instead of reloading it.
        // =========================================================

        const WA_LOG = '[Scaler WhatsApp DNP]';
        const WA_WINDOW_NAME = 'scaler_whatsapp';
        const BDA_NAME_KEY = 'scalerCrm.bdaName';
        const WA_PHONE_SELECTOR = 'button[class*="_copyButtonRow"] span[class*="_copyButtonText"]';
        const WA_NAME_SELECTOR = 'h3[class*="_leadTitle_"]';

        // Saved per browser in the CRM's localStorage, so script auto-updates never wipe it.
        function askForBdaName(current) {
            const entered = window.prompt(
                'Your first name for WhatsApp DNP messages\n("Hey <lead>, <your name> here from Scaler"):',
                current || ''
            );
            if (entered === null) return null;
            const name = entered.trim();
            if (!name) return null;
            localStorage.setItem(BDA_NAME_KEY, name);
            return name;
        }

        function getBdaName() {
            const saved = (localStorage.getItem(BDA_NAME_KEY) || '').trim();
            // Suggest the first name from the CRM login.
            return saved || askForBdaName((identity?.name || '').split(/\s+/)[0]);
        }

        function getLeadName() {
            const name = document.querySelector(WA_NAME_SELECTOR)?.innerText.trim();
            if (!name) throw new Error('Lead name not found on this page.');
            return name;
        }

        function getPhoneNumber() {
            const phone = document.querySelector(WA_PHONE_SELECTOR)?.innerText.trim();
            if (!phone) throw new Error('Lead phone number not found on this page.');
            return phone;
        }

        function buildDnpMessage(leadName, bdaName) {
            return `Hey ${leadName},\n` +
                `${bdaName} here from Scaler.\n\n` +
                'Tried reaching you earlier, I understand you were busy at the time.\n' +
                'Do let me know when would be a good time to connect.';
        }

        function copyPhoneToClipboard(phone) {
            navigator.clipboard.writeText(phone).catch(() => {
                const textarea = document.createElement('textarea');
                textarea.value = phone;
                textarea.style.cssText = 'position:fixed; opacity:0;';
                document.body.appendChild(textarea);
                textarea.select();
                document.execCommand('copy');
                textarea.remove();
            });
        }

        function buildWhatsAppUrl(job) {
            return `${WA_ORIGIN}/?scalerPhone=${encodeURIComponent(job.phone)}` +
                `&scalerMessage=${encodeURIComponent(job.message)}` +
                `&scalerTrigger=${encodeURIComponent(job.id)}`;
        }

        // Must be called synchronously inside the click handler (popup rules).
        function sendToWhatsApp(job) {
            const win = window.open(buildWhatsAppUrl(job), WA_WINDOW_NAME);
            if (!win) throw new Error('Popup was blocked. Allow popups for sales.crm.scaler.com and click again.');
            return Promise.resolve('opened WhatsApp tab');
        }

        function onWhatsAppClick(event, button) {
            if (button.disabled) return;

            // Shift+click = change your saved name only.
            if (event.shiftKey) {
                const name = askForBdaName(localStorage.getItem(BDA_NAME_KEY));
                if (name) showToast(`✓ WhatsApp name saved: ${name}`);
                return;
            }

            try {
                const bdaName = getBdaName();
                if (!bdaName) return;

                const leadName = getLeadName();
                const phone = getPhoneNumber();
                const job = {
                    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    phone,
                    message: buildDnpMessage(leadName, bdaName)
                };

                copyPhoneToClipboard(phone);
                setBusy(button, true, 'Opening WhatsApp');

                sendToWhatsApp(job)
                    .then(mode => {
                        console.log(WA_LOG, 'WhatsApp:', mode);
                        trackSuccess('WHATSAPP_DNP', 'WhatsApp DNP');
                        button.textContent = '✓ Sent to WhatsApp';
                        return sleep(1200);
                    })
                    .catch(error => {
                        console.error(WA_LOG, error);
                        trackFailure('WHATSAPP_DNP', 'WhatsApp DNP', error);
                        alert('WhatsApp DNP failed:\n\n' + error.message);
                    })
                    .finally(() => setBusy(button, false));
            } catch (error) {
                console.error(WA_LOG, error);
                trackFailure('WHATSAPP_DNP', 'WhatsApp DNP', error);
                alert('WhatsApp DNP failed:\n\n' + error.message);
                setBusy(button, false);
            }
        }

        // =========================================================
        // CRM INITIALIZATION
        // =========================================================

        const initInterval = setInterval(() => {
            if (!document.body) return;
            clearInterval(initInterval);

            injectStyles();

            const dnpBtn = createFixedButton({
                id: 'crm-dnp-btn', text: 'DNP', top: 20, right: 350, width: 132, accent: 'dnp', caret: true
            });
            dnpBtn.addEventListener('click', event => {
                event.stopPropagation();
                if (!dnpBtn.disabled) {
                    toggleMenu(dnpBtn, 'crm-dnp-menu', 'Log a DNP · adds note', menu => buildDnpMenu(menu, dnpBtn));
                }
            });

            const callBtn = createFixedButton({
                id: 'crm-call-btn', text: 'Call Lead', top: 70, right: 350, width: 132, accent: 'call'
            });
            callBtn.addEventListener('click', () => runAction(callBtn, 'Call Lead', callLead, {
                action: 'CALL_LEAD',
                detail: 'Call Lead'
            }));

            const otgBtn = createFixedButton({
                id: 'crm-otg-standalone-btn', text: 'OTG', top: 20, right: 494, width: 152, accent: 'otg', caret: true
            });
            otgBtn.addEventListener('click', event => {
                event.stopPropagation();
                if (!otgBtn.disabled) {
                    toggleMenu(otgBtn, 'crm-otg-menu', 'Mark OTG · reason', menu => buildOtgMenu(menu, otgBtn));
                }
            });

            const waBtn = createFixedButton({
                id: 'scaler-open-whatsapp', text: 'WhatsApp DNP', top: 70, right: 494, width: 152, accent: 'whatsapp'
            });
            waBtn.title = 'Shift+click to change the name used in the message';
            waBtn.addEventListener('click', event => onWhatsAppClick(event, waBtn));

            // Find out who is logged in (once per page load, invisible).
            setTimeout(refreshIdentity, 1500);

            console.log('[CRM Combined] All CRM buttons initialized.');
        }, 300);
    }

    // =========================================================
    // WHATSAPP WEB SIDE
    // Accepts jobs from the CRM tab (postMessage) or from URL params.
    // Fills the message but NEVER sends it.
    // =========================================================

    if (IS_WHATSAPP) {
        const WA_LOG = '[Scaler WhatsApp DNP]';
        const waLog = (...args) => console.log(WA_LOG, ...args);

        const SELECTORS = {
            newChat: [
                'button[aria-label="New chat"]',
                '[title="New chat"]',
                '[data-icon="new-chat-outline"]',
                '[data-icon="new-chat"]'
            ],
            search: [
                'input[aria-label="Search name, number or @username"]',
                'input[aria-label="Search name or number"]'
            ],
            rows: '[data-testid="cell-frame-container"], div[role="button"], div[role="listitem"], div[role="row"]',
            messageBox: [
                '#main footer div[data-testid="conversation-compose-box-input"][contenteditable="true"]',
                '#main footer div[contenteditable="true"][role="textbox"]',
                '#main footer div[contenteditable="true"]'
            ]
        };
        const NON_CONTACT_ROWS = /^(new group|new contact|new community)/i;

        function firstVisible(selectors, root = document) {
            for (const selector of selectors) {
                const el = [...root.querySelectorAll(selector)].find(isVisible);
                if (el) return el;
            }
            return null;
        }

        function isTextField(el) {
            return !!el && el !== document.body && (el.tagName === 'INPUT' || el.isContentEditable);
        }

        function fieldText(el) {
            return el.tagName === 'INPUT' ? el.value : el.innerText;
        }

        function pasteText(el, text) {
            const data = new DataTransfer();
            data.setData('text/plain', text);
            el.dispatchEvent(new ClipboardEvent('paste', {
                clipboardData: data, bubbles: true, cancelable: true
            }));
        }

        function typeInto(el, text) {
            el.focus();
            document.execCommand('selectAll', false, null);
            document.execCommand('insertText', false, text);
            if (normalizePhone(fieldText(el)).includes(normalizePhone(text))) return;

            // Fallbacks for fields that ignore execCommand.
            if (el.tagName === 'INPUT') {
                Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, text);
                el.dispatchEvent(new Event('input', { bubbles: true }));
            } else {
                pasteText(el, text);
            }
        }

        async function openNewChat() {
            const before = document.activeElement;
            const icon = await waitFor(() => firstVisible(SELECTORS.newChat), 'WhatsApp "New chat" button', 60000);
            (icon.closest('button, [role="button"]') || icon).click();
            waLog('New chat clicked.');

            // WhatsApp focuses the new-chat search box; use that if the known labels don't match
            // (they change with WhatsApp's language and version).
            return waitFor(() => {
                const known = firstVisible(SELECTORS.search);
                if (known) return known;
                const active = document.activeElement;
                if (isTextField(active) && active !== before && !active.closest('#main')) return active;
                return null;
            }, 'new chat search box', 10000);
        }

        function getRows(container) {
            const rows = [...container.querySelectorAll(SELECTORS.rows)].filter(row =>
                isVisible(row) &&
                row.querySelector('span[title]') &&
                !NON_CONTACT_ROWS.test(row.innerText.trim())
            );
            // Keep only the innermost rows (listitem > button > ... nesting).
            return rows.filter(row => !rows.some(other => other !== row && row.contains(other)));
        }

        // Results panel = nearest ancestor of the search box that has rows,
        // stopping before the main chat list so we never click an old chat.
        function getResultRows(searchBox) {
            for (let el = searchBox.parentElement; el && el !== document.body; el = el.parentElement) {
                if (el.querySelector('#pane-side, #main')) break;
                const rows = getRows(el);
                if (rows.length) return rows;
            }
            return [];
        }

        async function openMatchingResult(searchBox, phone) {
            const target = normalizePhone(phone).slice(-10);
            const rowMatches = row => {
                const titles = [...row.querySelectorAll('span[title]')].map(s => s.getAttribute('title')).join(' ');
                return normalizePhone(`${titles} ${row.innerText}`).includes(target);
            };

            let row = null;
            let exactMatch = true;
            try {
                row = await waitFor(
                    () => getResultRows(searchBox).find(rowMatches),
                    'a contact matching the number',
                    5000
                );
            } catch (e) {
                // Saved contacts show a name, not the number: take the only/first search result.
                const rows = getResultRows(searchBox);
                if (!rows.length) throw new Error(`No WhatsApp account found for ${phone}.`);
                row = rows[0];
                exactMatch = false;
            }

            const title = row.querySelector('span[title]')?.getAttribute('title') || '';
            (row.matches('[role="button"]') ? row : row.querySelector('[role="button"]') || row).click();
            waLog('Opened chat:', title);

            await waitFor(() => {
                const header = document.querySelector('#main header');
                return header && (!title || header.innerText.includes(title));
            }, `chat "${title}" to open`, 8000);

            return { title, exactMatch };
        }

        async function insertMessage(message) {
            const box = await waitFor(() => firstVisible(SELECTORS.messageBox), 'message box', 15000);
            box.focus();

            // Clear any old draft, then paste (keeps line breaks).
            document.execCommand('selectAll', false, null);
            document.execCommand('delete', false, null);
            pasteText(box, message);

            const filled = await waitFor(() => box.innerText.trim().length > 0, 'message text', 1500)
                .catch(() => false);
            if (!filled) {
                document.execCommand('insertText', false, message);
            }
            if (!box.innerText.trim()) throw new Error('Could not fill the message box.');
        }

        async function runJob({ phone, message }) {
            try {
                waLog('Job:', phone);
                showToast('⏳ Opening chat…', 3000);

                const searchBox = await openNewChat();
                typeInto(searchBox, phone);
                const { title, exactMatch } = await openMatchingResult(searchBox, phone);
                await insertMessage(message);

                showToast(exactMatch
                    ? '✓ DNP message ready — review and send.'
                    : `⚠️ Opened "${title}" by search, not by exact number.\nCheck it's the right lead before sending.`,
                exactMatch ? 5000 : 9000);
                waLog('Message ready. NOT sent.');
            } catch (error) {
                console.error(WA_LOG, error);
                showToast('❌ ' + error.message, 8000);
            }
        }

        let queue = Promise.resolve();
        const enqueue = job => { queue = queue.then(() => runJob(job)); };

        // Jobs come in through the URL that the CRM opens.
        const params = new URLSearchParams(window.location.search);
        const phone = params.get('scalerPhone');
        const message = params.get('scalerMessage');
        if (phone && message) {
            window.history.replaceState({}, document.title, `${WA_ORIGIN}/`);
            enqueue({ phone: phone.slice(0, 30), message: message.slice(0, 2000) });
        }
    }

})();
