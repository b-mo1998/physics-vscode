import type { JobOptions } from '../src/jobs';
import { scientificPages } from './agentSchema';
import type { ViewContext } from './agentView';

export type DraftOptions = Pick<JobOptions, 'template' | 'name' | 'tasks' | 'nodes' | 'hours' | 'memory'>;
export type ReviewedJob = {
  options: DraftOptions;
  templates: { templates: { id: string }[]; defaults: Partial<JobOptions> };
};

// Host-reviewed drafts only prefill the resource form. Account, module, partition
// and executable path remain under the control of the installed host profile.
export function readDraft(options: any, context: ViewContext): DraftOptions {
  if (
    context.busy ||
    !scientificPages.includes(context.page) ||
    document.querySelector('dialog[open], [data-projection-draft]')
  ) {
    throw Error('Open a scientific view and finish any edits before loading a job draft.');
  }
  const inRange = (v: unknown, max: number) =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= max;
  if (
    !options ||
    Object.keys(options).length !== 6 ||
    !['vasp_std', 'vasp_gam', 'vasp_ncl'].includes(options.template) ||
    typeof options.name !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(options.name) ||
    !inRange(options.nodes, 128) ||
    !inRange(options.tasks, 1024) ||
    !inRange(options.memory, 4096) ||
    !inRange(options.hours, 336)
  )
    throw Error('Invalid Slurm draft. Check the template, name and CPU resources.');
  const { template, name, tasks, nodes, hours, memory } = options;
  return { template, name, tasks, nodes, hours, memory };
}

export function draftDefaults(job: ReviewedJob) {
  const { options, templates } = job;
  if (!templates.templates.some((t) => t.id === options.template))
    throw Error('The requested template is unavailable.');
  const executable = (templates.defaults.executable || '')
    .trim()
    .replace(/(^|\/)vasp_(std|gam|ncl)$/, '$1' + options.template);
  return { ...templates.defaults, ...options, executable };
}
