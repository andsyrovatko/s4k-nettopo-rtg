import { Check, X } from 'lucide-react';
import { validatePasswordPolicy } from '@nettopo-rtg/shared';
import { useI18n } from '../../i18n/I18nContext';

interface PasswordChecklistProps {
  password: string;
  confirmPassword: string;
}

export function PasswordChecklist({ password, confirmPassword }: PasswordChecklistProps) {
  const { t } = useI18n();
  const status = validatePasswordPolicy(password);
  const matches = password.length > 0 && password === confirmPassword;

  const rules = [
    { ok: status.minLength, label: t('settings.passwordRules.minLength') },
    { ok: status.noCyrillic, label: t('settings.passwordRules.noCyrillic') },
    { ok: status.hasUppercase, label: t('settings.passwordRules.hasUppercase') },
    { ok: status.hasDigit, label: t('settings.passwordRules.hasDigit') },
    { ok: matches, label: t('settings.passwordRules.mustMatch') },
  ];

  return (
    <ul className="space-y-1 text-[11px]">
      {rules.map((rule) => (
        <li
          key={rule.label}
          className={`flex items-center gap-1.5 ${
            rule.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'
          }`}
        >
          {rule.ok ? <Check className="w-3.5 h-3.5 shrink-0" /> : <X className="w-3.5 h-3.5 shrink-0 text-red-400" />}
          <span>{rule.label}</span>
        </li>
      ))}
    </ul>
  );
}
