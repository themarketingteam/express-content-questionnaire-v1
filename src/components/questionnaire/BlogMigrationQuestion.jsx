import React from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { Plus, X } from "lucide-react";
import { BLOG_MIGRATION_QUESTION, DEFAULT_MAX_BLOGS, MAX_ADDITIONAL_BLOG_PAGES, blogMigrationHomepageWarning } from "../../lib/blogMigration.js";
import RadioQuestion from "./RadioQuestion.jsx";
import QuestionValidationBadge from "./QuestionValidationBadge.jsx";

const inputClassName = "mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 font-normal text-slate-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500";

export default function BlogMigrationQuestion({ value, onChange, isOpen, onClick, error, showError, questionNumber }) {
  const reduceMotion = useReducedMotion();
  const requested = value?.requested === true;
  const additionalBlogPages = Array.isArray(value?.additionalBlogPages) ? value.additionalBlogPages : [];
  const warning = blogMigrationHomepageWarning(value?.blogHomePageUrl);
  const update = (change) => onChange({ ...value, requested: true, ...change });
  const updatePage = (index, change) => update({
    additionalBlogPages: additionalBlogPages.map((page, pageIndex) => pageIndex === index ? { ...page, ...change } : page),
  });

  return (
    <div className="space-y-4">
      <RadioQuestion
        questionNumber={questionNumber}
        title={BLOG_MIGRATION_QUESTION}
        titleStatus={
          <div className="inline-flex shrink-0" role="status">
            <span className="sr-only">{error ? "Needs attention" : "Complete"}</span>
            <QuestionValidationBadge status={error ? "needs_attention" : "complete"} compact />
          </div>
        }
        options={["Yes", "No"]}
        twoColumnOptions
        selected={requested ? "Yes" : "No"}
        onSelect={(option) => onChange(option === "Yes"
          ? { requested: true, blogHomePageUrl: "", maxBlogs: DEFAULT_MAX_BLOGS, additionalBlogPages: [] }
          : { requested: false })}
        isOpen={isOpen}
        onClick={onClick}
        allowReset={false}
        name="blog-migration-requested"
      />
      <AnimatePresence initial={false}>
        {isOpen && requested && (
          <motion.div
            key="blog-migration-details"
            initial={reduceMotion ? false : { height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: reduceMotion ? 0 : 0.2 }}
            className="overflow-hidden"
          >
            <div className="space-y-4 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm">
              <label className="block text-sm font-semibold text-slate-800">
                Blog Page Link
                <input
                  className={inputClassName}
                  type="text"
                  inputMode="url"
                  autoComplete="url"
                  maxLength={2048}
                  value={value?.blogHomePageUrl ?? ""}
                  onChange={(event) => update({ blogHomePageUrl: event.target.value })}
                  placeholder="example.com/blog"
                  aria-required="true"
                  aria-describedby={warning ? "blog-migration-link-help blog-migration-homepage-warning" : "blog-migration-link-help"}
                />
              </label>
              <p id="blog-migration-link-help" className="text-slate-600">Enter the main listing for your existing blog.</p>
              {warning && (
                <p id="blog-migration-homepage-warning" role="status" className="text-sm text-amber-800">
                  {warning}
                </p>
              )}
              <label className="block max-w-xs font-semibold text-slate-800">
                Number of blog posts
                <input
                  className={inputClassName}
                  type="text"
                  inputMode="numeric"
                  value={value?.maxBlogs ?? DEFAULT_MAX_BLOGS}
                  onChange={(event) => update({ maxBlogs: event.target.value })}
                  aria-required="true"
                  aria-describedby="blog-migration-count-help"
                />
              </label>
              <p id="blog-migration-count-help" className="text-sm text-slate-600">Enter 1–800 posts total across all blog pages.</p>
              {additionalBlogPages.map((page, index) => (
                <fieldset key={index} className="grid min-w-0 gap-3 rounded-lg border border-slate-200 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                  <legend className="px-1 font-semibold text-slate-700">Additional blog page {index + 1}</legend>
                  <label className="block min-w-0 font-medium text-slate-800">
                    Blog page link or path
                    <input className={inputClassName} type="text" inputMode="url" maxLength={2048} placeholder="/news"
                      value={page.path ?? page.url ?? ""} onChange={(event) => updatePage(index, { path: event.target.value })} aria-required="true" />
                  </label>
                  <label className="block min-w-0 font-medium text-slate-800">
                    Category label
                    <input className={inputClassName} type="text" maxLength={64} placeholder="company-news"
                      value={page.category ?? ""} onChange={(event) => updatePage(index, { category: event.target.value })} aria-required="true" />
                  </label>
                  <button
                    type="button"
                    aria-label={"Remove additional blog page " + (index + 1)}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center self-end justify-self-end rounded-lg text-slate-600 hover:bg-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                    onClick={() => update({ additionalBlogPages: additionalBlogPages.filter((_, pageIndex) => pageIndex !== index) })}
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </fieldset>
              ))}
              {additionalBlogPages.length < MAX_ADDITIONAL_BLOG_PAGES && (
                <button
                  type="button"
                  className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-slate-300 bg-white px-3 py-2 font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500"
                  onClick={() => update({ additionalBlogPages: [...additionalBlogPages, { path: "", category: "" }] })}
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Add another blog page
                </button>
              )}
              {showError && error && <p role="alert" className="text-sm font-medium text-red-700">{error}</p>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
