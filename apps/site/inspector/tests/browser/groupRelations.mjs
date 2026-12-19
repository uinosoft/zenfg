import assert from 'node:assert/strict';
import { resolve } from 'node:path';

// Follow the same group boundary in the hierarchy, summary and detail drawer.
export async function checkGroupRelations(page, output, fullSnapshot) {
    const snapshot = structuredClone(fullSnapshot);
    const { dependencies } = snapshot.graph;
    dependencies.push({ ...dependencies[0], kind: 'ordering' });
    const tab = name => page.getByRole('tab', { name, exact: true });
    const button = name => page.getByRole('button', { name, exact: true });
    const toggleOrdering = async shown => {
        await button('Display').click();
        const ordering = button('Ordering dependencies');
        await ordering.press('Space');
        assert.equal(await ordering.getAttribute('aria-pressed'), String(shown));
        await page.keyboard.press('Escape');
    };
    const pane = page.locator('.zenfg-inspector-inspector');
    const content = pane.locator('.zenfg-inspector-inspector-content');
    const fits = () => content.evaluate(el => el.scrollWidth <= el.clientWidth + 1);
    const section = name => content.locator(`section[data-group-relation="${name}"]`);
    try {
        await page.evaluate(snapshot => themeQA.inspector.setSnapshot(snapshot), snapshot);
        await tab('Graph').click();
        await toggleOrdering(false);
        await tab('Passes').click();
        await tab('Group Hierarchy').click();
        const table = page.locator('.zenfg-inspector-group-table');
        const group = table.getByRole('button', { name: 'PostFX', exact: true });
        const headings = await table.locator('thead th').allTextContents();
        const cells = await group.evaluate(button => [...button.closest('tr').cells].map(cell => cell.textContent));
        assert.deepEqual(['Value inputs', 'Value outputs', 'Ordering'].map(name => cells[headings.indexOf(name)]), ['1', '0', '1']);
        await group.press('Enter');
        await tab('Summary').click();
        const facts = await content.locator('dt').evaluateAll(rows => Object.fromEntries(rows.map(row => [row.textContent, row.nextElementSibling.textContent])));
        assert.deepEqual([facts['Value inputs'], facts['Value outputs'], facts['Ordering deps']], ['1', '0', '1']);
        await tab('Relations').click();
        for (const [name, count] of Object.entries({ inputs: 1, outputs: 0, declarations: 1, ordering: 1, roots: 1 })) {
            assert.ok((await section(name).locator('h3').textContent()).endsWith(` ${count}`), `${name} count includes all recorded relations even when ordering is hidden`);
        }
        const input = section('inputs').locator('details[data-trace-key]');
        await input.locator('summary').press('Enter');
        assert.equal(await input.getByRole('button', { name: /node:scene/ }).textContent(), 'scene');
        assert.equal(await input.getByRole('button', { name: /node:present/ }).textContent(), 'present');
        assert.ok(await fits(), 'docked group relations fit');
        await page.setViewportSize({ width: 320, height: 844 });
        await page.waitForFunction(() => document.querySelector('.zenfg-inspector-inspector')?.getAttribute('aria-modal') === 'true');
        const ordering = section('ordering').locator('details[data-trace-key]');
        await ordering.locator('summary').press('Space');
        const upstream = ordering.getByRole('button', { name: /node:scene/ });
        await upstream.evaluate(el => el.scrollIntoView({ block: 'center' }));
        assert.ok(await fits(), 'group relations fit the drawer');
        await page.screenshot({ path: resolve(output, 'group-relations-drawer.png'), animations: 'disabled' });
        const scrollTop = () => content.evaluate(el => el.scrollTop);
        const before = await scrollTop();
        assert.ok(before > 0, 'exercise navigation from a scrolled group');
        await upstream.press('Enter');
        assert.equal(await pane.locator('header strong').textContent(), 'scene');
        await pane.locator('.zenfg-inspector-trace-back').press('Enter');
        assert.equal(await pane.locator('header strong').textContent(), 'PostFX');
        assert.ok(await input.evaluate(el => el.open), 'Back restores earlier expanded entries');
        assert.ok(await upstream.evaluate(el => el === document.activeElement), 'Back restores the ordering link focus');
        assert.equal(await scrollTop(), before);
        await button('Close inspector').click();
        assert.equal(await tab('Group Hierarchy').getAttribute('aria-selected'), 'true');
        await tab('Pass List').click();
        await tab('Graph').click();
        await toggleOrdering(true);
    } finally {
        await page.setViewportSize({ width: 1277, height: 920 });
        await page.evaluate(() => themeQA.inspector.setSnapshot(themeQA.snapshot));
    }
}
