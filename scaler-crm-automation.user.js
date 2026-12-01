// ==UserScript==
// @name         Scaler CRM - Combined Automation Claude
// @namespace    http://tampermonkey.net/
// @version      5.3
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

    const SCRIPT_VERSION = '5.3';
    const CRM_ORIGIN = 'https://sales.crm.scaler.com';
    const WA_ORIGIN = 'https://web.whatsapp.com';
    const IS_CRM = window.location.origin === CRM_ORIGIN;
    const IS_WHATSAPP = window.location.origin === WA_ORIGIN;
    console.log(`[CRM Combined v${SCRIPT_VERSION}] Loaded on:`, window.location.hostname);

    // =========================================================
    // SHARED: TRACKING
    // Events are sent only AFTER an action completes successfully.
    // =========================================================

    const CLICK_TRACKER_URL = 'https://zisxaykwhdfxvitbgsjq.supabase.co/functions/v1/track-click';
    const FEATURE_TRACKER_URL = 'https://zisxaykwhdfxvitbgsjq.supabase.co/functions/v1/track-feature';

    function postEvent(url, action) {
        fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action }),
            keepalive: true
        }).then(response => {
            if (!response.ok) console.warn('[CRM Combined] Tracking returned status:', response.status, action);
        }).catch(error => console.warn('[CRM Combined] Tracking failed:', action, error));
    }

    const trackClick = action => postEvent(CLICK_TRACKER_URL, action);
    const trackFeature = action => postEvent(FEATURE_TRACKER_URL, action);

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

        // ---------------- Fixed buttons + menus ----------------

        function createFixedButton({ id, text, top, right, background }) {
            const existing = document.getElementById(id);
            if (existing) return existing;

            const btn = document.createElement('button');
            btn.id = id;
            btn.type = 'button';
            btn.className = 'scaler-crm-btn';
            btn.textContent = text;
            btn.dataset.label = text;
            btn.style.cssText = `
                position: fixed; top: ${top}px; right: ${right}px; z-index: 999999;
                padding: 12px 18px; background: ${background}; color: #fff;
                border: 0; border-radius: 8px; cursor: pointer;
                font-size: 14px; font-weight: 700; box-shadow: 0 4px 10px rgba(0,0,0,.2);
            `;
            btn.addEventListener('mouseenter', () => { if (!btn.disabled) btn.style.opacity = '0.85'; });
            btn.addEventListener('mouseleave', () => { if (!btn.disabled) btn.style.opacity = '1'; });
            document.body.appendChild(btn);
            return btn;
        }

        function setBusy(btn, busy, busyText) {
            btn.disabled = busy;
            btn.style.opacity = busy ? '0.6' : '1';
            btn.style.cursor = busy ? 'wait' : 'pointer';
            btn.textContent = busy && busyText ? busyText : btn.dataset.label;
        }

        async function runAction(btn, name, fn) {
            if (btn.disabled) return;
            setBusy(btn, true);
            try {
                await fn();
            } catch (err) {
                console.error(`[CRM Combined] ${name} stopped:`, err);
                alert(`${name} stopped.\n\n${err.message}\n\nPlease check the CRM form.`);
            } finally {
                setBusy(btn, false);
            }
        }

        function closeAllMenus() {
            document.querySelectorAll('.scaler-crm-menu').forEach(menu => menu.remove());
        }

        function toggleMenu(anchor, menuId, build) {
            if (document.getElementById(menuId)) {
                closeAllMenus();
                return;
            }
            closeAllMenus();

            const rect = anchor.getBoundingClientRect();
            const menu = document.createElement('div');
            menu.id = menuId;
            menu.className = 'scaler-crm-menu';
            menu.style.cssText = `
                position: fixed; top: ${rect.bottom + 6}px;
                right: ${Math.max(8, window.innerWidth - rect.right)}px;
                z-index: 1000000; min-width: 230px; padding: 6px;
                background: #fff; color: #222; border: 1px solid #d9d9d9;
                border-radius: 8px; box-shadow: 0 6px 18px rgba(0,0,0,.18);
                font-size: 13px;
            `;
            build(menu);
            document.body.appendChild(menu);
        }

        function menuButton(text, onClick, extraStyle = '') {
            const option = document.createElement('button');
            option.type = 'button';
            option.textContent = text;
            option.style.cssText = `
                display: block; width: 100%; padding: 9px 12px; text-align: left;
                background: #fff; color: #222; border: 0; border-radius: 5px;
                cursor: pointer; font-size: 13px; ${extraStyle}
            `;
            option.addEventListener('mouseenter', () => { option.style.background = '#f3f3f3'; });
            option.addEventListener('mouseleave', () => { option.style.background = '#fff'; });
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
        // 3. Log ONE DNP event
        // =========================================================

        // Edit these to change the menu. `note` is the text written to the CRM.
        const DNP_NOTE_TYPES = [
            { label: 'DNP', note: 'DNP' },
            { label: 'Fwd to VM', note: 'Fwd to voicemail' },
            { label: 'SWO', note: 'SWO' }
        ];
        const DNP_COUNTS = [1, 2, 3];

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

            trackClick('DNP');
            console.log('[DNP] Done ✅');
        }

        function buildDnpMenu(menu, dnpBtn) {
            const runDnp = note => runAction(dnpBtn, 'DNP', () => processDNP(note));

            DNP_NOTE_TYPES.forEach(type => {
                const row = document.createElement('div');
                row.style.cssText = 'display:flex; align-items:center; gap:6px; padding:3px 4px;';

                const label = document.createElement('span');
                label.textContent = type.label;
                label.style.cssText = 'width:78px; font-weight:600;';
                row.appendChild(label);

                DNP_COUNTS.forEach(count => {
                    row.appendChild(menuButton(
                        `${count}x`,
                        () => runDnp(`${type.note} ${count}x`),
                        'flex:1; width:auto; text-align:center; border:1px solid #d9d9d9; padding:7px 0;'
                    ));
                });

                menu.appendChild(row);
            });

            const divider = document.createElement('div');
            divider.style.cssText = 'border-top:1px solid #eee; margin:6px 0 4px;';
            menu.appendChild(divider);
            menu.appendChild(menuButton('DNP without note', () => runDnp(null), 'color:#666;'));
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

            trackClick('CALL_LEAD');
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
            trackFeature('OTG_BUTTON');
            console.log(`[OTG] Submitted: ${reason.label}`);
        }

        function buildOtgMenu(menu, otgBtn) {
            OTG_REASONS.forEach(reason => {
                menu.appendChild(menuButton(
                    reason.label,
                    () => runAction(otgBtn, 'OTG automation', () => runOTG(reason))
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
            return saved || askForBdaName('');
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
                setBusy(button, true, '⏳ OPENING...');

                sendToWhatsApp(job)
                    .then(mode => {
                        console.log(WA_LOG, 'WhatsApp:', mode);
                        trackFeature('WHATSAPP_DNP');
                        button.textContent = '✅ SENT TO WHATSAPP';
                        return sleep(1200);
                    })
                    .catch(error => {
                        console.error(WA_LOG, error);
                        alert('WhatsApp DNP failed:\n\n' + error.message);
                    })
                    .finally(() => setBusy(button, false));
            } catch (error) {
                console.error(WA_LOG, error);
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

            const dnpBtn = createFixedButton({
                id: 'crm-dnp-btn', text: '📞 DNP ▾', top: 20, right: 350, background: '#1677ff'
            });
            dnpBtn.addEventListener('click', event => {
                event.stopPropagation();
                if (!dnpBtn.disabled) toggleMenu(dnpBtn, 'crm-dnp-menu', menu => buildDnpMenu(menu, dnpBtn));
            });

            const callBtn = createFixedButton({
                id: 'crm-call-btn', text: '☎️ Call Lead', top: 70, right: 350, background: '#52c41a'
            });
            callBtn.addEventListener('click', () => runAction(callBtn, 'Call Lead', callLead));

            const otgBtn = createFixedButton({
                id: 'crm-otg-standalone-btn', text: '🚫 OTG', top: 20, right: 470, background: '#cf1322'
            });
            otgBtn.addEventListener('click', event => {
                event.stopPropagation();
                if (!otgBtn.disabled) toggleMenu(otgBtn, 'crm-otg-menu', menu => buildOtgMenu(menu, otgBtn));
            });

            const waBtn = createFixedButton({
                id: 'scaler-open-whatsapp', text: '📱 WHATSAPP DNP', top: 70, right: 480, background: '#25D366'
            });
            waBtn.title = 'Shift+click to change the name used in the message';
            waBtn.addEventListener('click', event => onWhatsAppClick(event, waBtn));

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
