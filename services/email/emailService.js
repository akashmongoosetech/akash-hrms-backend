const { sendEmail } = require('./brevoClient');
const { renderTemplate } = require('./emailTemplates');
const { logEmailInit, logEmailSent, logEmailFailed } = require('./emailLogger');
const config = require('../../config/email');

async function sendTemplatedEmail({ to, toName, subject, templateName, templateData, emailType, relatedEntityId, relatedEntityType, ctaUrl, ctaText }) {
  if (!config.isConfigured) {
    console.warn('[Email Service] Brevo not configured, skipping email:', { to, emailType });
    return { skipped: true };
  }

  const logData = {
    recipientEmail: to,
    recipientName: toName,
    subject,
    emailType,
    relatedEntityId,
    relatedEntityType,
  };

  let logId;
  try {
    logId = await logEmailInit(logData);
  } catch (logError) {
    console.error('[Email Service] Failed to log email init:', logError.message);
  }

  try {
    const mergedTemplateData = {
      ...templateData,
      ctaUrl: ctaUrl || templateData.ctaUrl,
      ctaText: ctaText || templateData.ctaText,
    };
    
    const htmlContent = renderTemplate(templateName, mergedTemplateData);
    
    const payload = {
      sender: {
        name: config.senderName,
        email: config.senderEmail,
      },
      to: [
        {
          email: to,
          name: toName,
        },
      ],
      subject,
      htmlContent,
      textContent: htmlContent.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(),
    };

    const result = await sendEmail(payload);
    
    if (logId) {
      await logEmailSent(logId, result.messageId);
    }

    console.log(`[Email Service] Email sent successfully:`, { to, emailType, messageId: result.messageId });
    return { success: true, messageId: result.messageId };
  } catch (error) {
    console.error('[Email Service] Failed to send email:', { to, emailType, error: error.message });
    
    if (logId) {
      await logEmailFailed(logId, error.message);
    }

    throw error;
  }
}

async function sendWelcomeEmail(user) {
  const loginUrl = `${config.frontendUrl}/login`;
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: `Welcome to SoSapient Inc. | Your Onboarding Details`,
    templateName: 'welcome',
    templateData: {
      userName: `${user.firstName} ${user.lastName}`,
      firstName: user.firstName,
      email: user.email,
      employeeCode: user.employeeCode,
      role: user.role,
      joiningDate: user.joiningDate ? new Date(user.joiningDate).toLocaleDateString() : 'Not specified',
      status: user.status,
      loginUrl,
    },
    ctaUrl: loginUrl,
    ctaText: 'Access Your Account',
    emailType: 'welcome',
    relatedEntityId: user._id,
    relatedEntityType: 'User',
  });
}

async function sendForgotPasswordEmail(user, resetUrl) {
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: 'Reset Your Password – SoSapient Inc.',
    templateName: 'forgotPassword',
    templateData: {
      userName: `${user.firstName} ${user.lastName}`,
      resetUrl,
    },
    ctaUrl: resetUrl,
    ctaText: 'Reset My Password',
    emailType: 'forgot_password',
    relatedEntityId: user._id,
    relatedEntityType: 'User',
  });
}

async function sendPasswordChangedEmail(user) {
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: 'Your Password Has Been Changed – SoSapient Inc.',
    templateName: 'passwordChanged',
    templateData: {
      userName: `${user.firstName} ${user.lastName}`,
    },
    emailType: 'password_changed',
    relatedEntityId: user._id,
    relatedEntityType: 'User',
  });
}

async function sendEmployeeInvitationEmail(user, activationUrl) {
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: 'Invitation to Join SoSapient Inc.',
    templateName: 'employeeInvitation',
    templateData: {
      userName: `${user.firstName} ${user.lastName}`,
      designation: user.designation || user.role,
      department: user.department?.name || user.department || 'Not specified',
      joiningDate: user.joiningDate ? new Date(user.joiningDate).toLocaleDateString() : 'Not specified',
      employeeCode: user.employeeCode,
      activationUrl,
    },
    ctaUrl: activationUrl,
    ctaText: 'Activate My Account',
    emailType: 'employee_invitation',
    relatedEntityId: user._id,
    relatedEntityType: 'User',
  });
}

async function sendEmployeeJoiningEmail(user) {
  const loginUrl = `${config.frontendUrl}/login`;
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: 'Joining Confirmed – SoSapient Inc.',
    templateName: 'employeeJoining',
    templateData: {
      userName: `${user.firstName} ${user.lastName}`,
      employeeCode: user.employeeCode,
      designation: user.designation || user.role,
      department: user.department?.name || user.department || 'Not specified',
      reportingManager: user.reportingManager || 'Not assigned',
      joiningDate: user.joiningDate ? new Date(user.joiningDate).toLocaleDateString() : 'Not specified',
      loginUrl,
    },
    ctaUrl: loginUrl,
    ctaText: 'Access HRMS Portal',
    emailType: 'employee_joining',
    relatedEntityId: user._id,
    relatedEntityType: 'User',
  });
}

async function sendEmployeeOnboardingEmail(user, onboardingData) {
  const loginUrl = `${config.frontendUrl}/login`;
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: 'Onboarding Initiated – SoSapient Inc.',
    templateName: 'employeeOnboarding',
    templateData: {
      userName: `${user.firstName} ${user.lastName}`,
      employeeCode: user.employeeCode,
      designation: user.designation || user.role,
      department: user.department?.name || user.department || 'Not specified',
      reportingManager: user.reportingManager || 'Not assigned',
      joiningDate: user.joiningDate ? new Date(user.joiningDate).toLocaleDateString() : 'Not specified',
      documents: onboardingData.documents || ['Aadhar Card', 'PAN Card', 'Bank Details', 'Educational Certificates', 'Experience Letters'],
      importantDates: onboardingData.importantDates || ['Document submission: Within 7 days', 'Orientation: First working day', 'Probation review: After 3 months'],
      loginUrl,
    },
    ctaUrl: loginUrl,
    ctaText: 'Complete Onboarding',
    emailType: 'employee_onboarding',
    relatedEntityId: user._id,
    relatedEntityType: 'User',
  });
}

async function sendLeaveAppliedEmail(leave, approvers) {
  const leaveUrl = `${config.frontendUrl}/leave`;
  const startLabel = new Date(leave.startDate).toLocaleDateString();
  const endLabel = new Date(leave.endDate).toLocaleDateString();
  
  const promises = approvers.map((approver) =>
    sendTemplatedEmail({
      to: approver.email,
      toName: `${approver.firstName} ${approver.lastName}`,
      subject: `New Leave Application: ${leave.employeeId?.firstName} ${leave.employeeId?.lastName} – ${leave.leaveType}`,
      templateName: 'leaveApplied',
      templateData: {
        approverName: `${approver.firstName} ${approver.lastName}`,
        employeeName: `${leave.employeeId?.firstName} ${leave.employeeId?.lastName}`,
        employeeCode: leave.employeeId?.employeeCode,
        leaveType: leave.leaveType,
        startDate: startLabel,
        endDate: endLabel,
        daysRequested: leave.daysRequested,
        reason: leave.reason,
        leaveUrl,
      },
      ctaUrl: leaveUrl,
      ctaText: 'Review Leave Request',
      emailType: 'leave_applied',
      relatedEntityId: leave._id,
      relatedEntityType: 'Leave',
    })
  );

  return Promise.allSettled(promises);
}

async function sendLeaveStatusEmail(leave, status) {
  const leaveUrl = `${config.frontendUrl}/leave`;
  const startLabel = new Date(leave.startDate).toLocaleDateString();
  const endLabel = new Date(leave.endDate).toLocaleDateString();
  const employee = leave.employeeId;
  
  const templateName = status === 'Approved' ? 'leaveApproved' : 'leaveRejected';
  const subjectPrefix = status === 'Approved' ? 'Leave Approved' : 'Leave Rejected';
  
  return sendTemplatedEmail({
    to: employee.email,
    toName: `${employee.firstName} ${employee.lastName}`,
    subject: `${subjectPrefix}: ${leave.leaveType} (${startLabel} to ${endLabel})`,
    templateName,
    templateData: {
      employeeName: `${employee.firstName} ${employee.lastName}`,
      leaveType: leave.leaveType,
      startDate: startLabel,
      endDate: endLabel,
      daysRequested: leave.daysRequested,
      approverName: leave.approvedByName || leave.rejectedByName || 'Administrator',
      comments: leave.comments,
      leaveUrl,
    },
    ctaUrl: leaveUrl,
    ctaText: 'View Leave Details',
    emailType: `leave_${status.toLowerCase()}`,
    relatedEntityId: leave._id,
    relatedEntityType: 'Leave',
  });
}

async function sendAttendanceAlertEmail(user, alertData) {
  const attendanceUrl = `${config.frontendUrl}/attendance`;
  const alertTypeLabels = {
    missing_punch_in: 'Missing Punch-In',
    missing_punch_out: 'Missing Punch-Out',
    late_arrival: 'Late Arrival',
  };

  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: `Attendance Alert: ${alertTypeLabels[alertData.alertType] || 'Alert'} on ${alertData.date}`,
    templateName: 'attendanceAlert',
    templateData: {
      employeeName: `${user.firstName} ${user.lastName}`,
      alertType: alertData.alertType,
      alertTypeLabel: alertTypeLabels[alertData.alertType] || alertData.alertType,
      date: alertData.date,
      punchInTime: alertData.punchInTime,
      punchOutTime: alertData.punchOutTime,
      attendanceUrl,
    },
    ctaUrl: attendanceUrl,
    ctaText: 'Regularize Attendance',
    emailType: `attendance_${alertData.alertType}`,
    relatedEntityId: alertData.attendanceId,
    relatedEntityType: 'Attendance',
  });
}

async function sendPayrollNotificationEmail(user, payrollData) {
  const ctaUrl = payrollData.payslipUrl ? payrollData.payslipUrl : `${config.frontendUrl}/payroll`;
  const ctaText = payrollData.payslipUrl ? 'Download Payslip' : 'View Payroll';
  
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: `Payroll Notification – ${payrollData.month} ${payrollData.year}`,
    templateName: 'payrollNotification',
    templateData: {
      employeeName: `${user.firstName} ${user.lastName}`,
      month: payrollData.month,
      year: payrollData.year,
      grossSalary: payrollData.grossSalary,
      netSalary: payrollData.netSalary,
      paymentDate: payrollData.paymentDate,
      message: payrollData.message,
      ctaUrl,
      ctaText,
    },
    ctaUrl,
    ctaText,
    emailType: 'payroll_notification',
    relatedEntityId: payrollData.payrollId,
    relatedEntityType: 'Payroll',
  });
}

async function sendPayslipEmail(user, payslipData) {
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: `Payslip Available – ${payslipData.month} ${payslipData.year}`,
    templateName: 'payslipNotification',
    templateData: {
      employeeName: `${user.firstName} ${user.lastName}`,
      employeeCode: user.employeeCode,
      month: payslipData.month,
      year: payslipData.year,
      netSalary: payslipData.netSalary,
      payslipUrl: payslipData.payslipUrl,
    },
    ctaUrl: payslipData.payslipUrl,
    ctaText: 'Download Payslip',
    emailType: 'payslip_notification',
    relatedEntityId: payslipData.payslipId,
    relatedEntityType: 'Payslip',
  });
}

async function sendTaskAssignmentEmail(user, taskData) {
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: `New Task Assigned: ${taskData.taskTitle}`,
    templateName: 'taskAssigned',
    templateData: {
      employeeName: `${user.firstName} ${user.lastName}`,
      taskTitle: taskData.taskTitle,
      description: taskData.description,
      dueDate: taskData.dueDate,
      priority: taskData.priority,
      assignedBy: taskData.assignedByName,
      taskUrl: `${config.frontendUrl}/tasks/${taskData.taskId}`,
    },
    ctaUrl: `${config.frontendUrl}/tasks/${taskData.taskId}`,
    ctaText: 'View Task Details',
    emailType: 'task_assigned',
    relatedEntityId: taskData.taskId,
    relatedEntityType: 'Task',
  });
}

async function sendMeetingInvitationEmail(user, meetingData) {
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: `Meeting Invitation: ${meetingData.meetingTitle}`,
    templateName: 'meetingInvitation',
    templateData: {
      employeeName: `${user.firstName} ${user.lastName}`,
      meetingTitle: meetingData.meetingTitle,
      description: meetingData.description,
      meetingDate: meetingData.meetingDate,
      meetingTime: meetingData.meetingTime,
      duration: meetingData.duration,
      location: meetingData.location,
      meetingLink: meetingData.meetingLink,
      organizerName: meetingData.organizerName,
      meetingUrl: meetingData.meetingLink || `${config.frontendUrl}/meeting/join/${meetingData.meetingId}`,
    },
    ctaUrl: meetingData.meetingLink || `${config.frontendUrl}/meeting/join/${meetingData.meetingId}`,
    ctaText: 'View Meeting Details',
    emailType: 'meeting_invitation',
    relatedEntityId: meetingData.meetingId,
    relatedEntityType: 'Meeting',
  });
}

async function sendAccountVerificationEmail(user, verificationUrl) {
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: 'Verify Your Email – SoSapient Inc.',
    templateName: 'accountVerification',
    templateData: {
      userName: `${user.firstName} ${user.lastName}`,
      email: user.email,
      verificationUrl,
    },
    ctaUrl: verificationUrl,
    ctaText: 'Verify Email',
    emailType: 'account_verification',
    relatedEntityId: user._id,
    relatedEntityType: 'User',
  });
}

async function sendOffboardingEmail(user, offboardingData) {
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: 'Offboarding Initiated – SoSapient Inc.',
    templateName: 'offboarding',
    templateData: {
      employeeName: `${user.firstName} ${user.lastName}`,
      employeeCode: user.employeeCode,
      lastWorkingDay: offboardingData.lastWorkingDay,
      noticePeriod: offboardingData.noticePeriod,
      hrContact: offboardingData.hrContact || 'HR Department',
      tasks: offboardingData.tasks || [
        'Return company assets (laptop, phone, access cards)',
        'Complete knowledge transfer',
        'Clear all dues and reimbursements',
        'Submit exit interview form',
        'Update contact information for future correspondence',
      ],
      offboardingUrl: `${config.frontendUrl}/offboarding/${offboardingData.offboardingId}`,
    },
    ctaUrl: `${config.frontendUrl}/offboarding/${offboardingData.offboardingId}`,
    ctaText: 'View Offboarding Details',
    emailType: 'offboarding_initiated',
    relatedEntityId: offboardingData.offboardingId,
    relatedEntityType: 'Offboarding',
  });
}

async function sendProfileUpdateEmail(user, changes, updatedBy) {
  return sendTemplatedEmail({
    to: user.email,
    toName: `${user.firstName} ${user.lastName}`,
    subject: 'Your Profile Has Been Updated',
    templateName: 'profileUpdated',
    templateData: {
      employeeName: `${user.firstName} ${user.lastName}`,
      updatedBy: updatedBy ? `${updatedBy.firstName} ${updatedBy.lastName}` : 'Administrator',
      changes: changes.map((c) => ({
        field: c.label || c.field,
        oldValue: c.oldValue || 'Not set',
        newValue: c.newValue || 'Not set',
      })),
      profileUrl: `${config.frontendUrl}/profile`,
    },
    ctaUrl: `${config.frontendUrl}/profile`,
    ctaText: 'View Profile',
    emailType: 'profile_updated',
    relatedEntityId: user._id,
    relatedEntityType: 'User',
  });
}

module.exports = {
  sendWelcomeEmail,
  sendForgotPasswordEmail,
  sendPasswordChangedEmail,
  sendEmployeeInvitationEmail,
  sendEmployeeJoiningEmail,
  sendEmployeeOnboardingEmail,
  sendLeaveAppliedEmail,
  sendLeaveStatusEmail,
  sendAttendanceAlertEmail,
  sendPayrollNotificationEmail,
  sendPayslipEmail,
  sendTaskAssignmentEmail,
  sendMeetingInvitationEmail,
  sendAccountVerificationEmail,
  sendOffboardingEmail,
  sendProfileUpdateEmail,
};