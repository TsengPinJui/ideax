import React from 'react';
import { X, FileText, CheckCircle2 } from 'lucide-react';
import { CompetitionAdminReviewTab } from '../CompetitionAdminReviewTab';

interface AdminProposalReviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  onNotify?: (title: string, message: string) => void;
  initialSubTab?: 'metrics' | 'registrations' | 'experts' | 'proposals' | 'awards' | 'certificates' | 'rules_archive';
}

export const AdminProposalReviewModal: React.FC<AdminProposalReviewModalProps> = ({
  isOpen,
  onClose,
  onNotify,
  initialSubTab,
}) => {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto animate-in fade-in duration-200">
      <div className="max-w-6xl w-full max-h-[92vh] flex flex-col bg-stone-50 rounded-3xl shadow-2xl border border-stone-200 overflow-hidden relative my-6">
        {/* 頂部 Modal 標題列 */}
        <div className="p-4 sm:p-5 bg-white border-b border-stone-200 flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-emerald-600 text-white flex items-center justify-center font-black shadow-xs">
              <FileText className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="font-black text-base sm:text-lg text-stone-900">
                  創星季管理後台
                </h3>
                <span className="text-[10px] font-black px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-900 border border-emerald-300">
                  審核・決選・公布
                </span>
              </div>
              <p className="text-xs text-stone-500 mt-0.5">
                依流程處理報名與提案審核、決選名次、公布結果與獎勵發放。
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-stone-100 hover:bg-stone-200 text-stone-600 flex items-center justify-center cursor-pointer transition-colors"
            title="關閉"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* 內容主體 */}
        <div className="flex-1 p-4 sm:p-6 overflow-y-auto">
          <CompetitionAdminReviewTab
            initialSubTab={initialSubTab || 'registrations'}
            onNotify={onNotify}
            onClose={onClose}
          />
        </div>
      </div>
    </div>
  );
};
